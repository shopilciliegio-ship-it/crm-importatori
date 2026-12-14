"""
Import Ordini da Gmail — Il Ciliegio CRM
Legge email con soggetto "New Order", scarica allegato PDF Fieramente,
parsa i campi e aggiorna data/ordini.json su GitHub.
"""

import imaplib
import email
import email.header
import json
import os
import re
import base64
import io
import random
import signal
import string
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pdfplumber
import requests

# Senza questo, l'output di print() resta bufferizzato quando lo stdout non è un
# terminale (come nei log di GitHub Actions): non si vede nulla finché il buffer
# non si riempie o lo script non finisce, quindi un blocco appare come "silenzio
# totale" invece di mostrare a che punto si trova.
sys.stdout.reconfigure(line_buffering=True)


class ImapHardTimeout(Exception):
    """Sollevata quando un'operazione IMAP supera il timeout di sicurezza."""


def _alarm_handler(signum, frame):
    raise ImapHardTimeout('operazione IMAP bloccata oltre il timeout di sicurezza')


@contextmanager
def _hard_timeout(seconds):
    """Timeout 'duro' via segnale: a differenza del timeout sui socket, interrompe
    anche una chiamata bloccata prima che un socket esista — es. la risoluzione DNS
    di imap.gmail.com, il vero punto in cui import_ordini.py si è bloccato più volte
    (senza dare nessun errore) nonostante il timeout sul socket. Solo Unix
    (signal.alarm) — su piattaforme senza questo supporto, non fa nulla."""
    if not hasattr(signal, 'alarm'):
        yield
        return
    old_handler = signal.signal(signal.SIGALRM, _alarm_handler)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old_handler)

# ── Config da env (GitHub Secrets) ──────────────────────────────────────────
GMAIL_USER         = os.environ['GMAIL_USER']          # shop.ilciliegio@gmail.com
GMAIL_APP_PASSWORD = os.environ['GMAIL_APP_PASSWORD']
GH_TOKEN           = os.environ['GH_TOKEN']
GH_REPO            = os.environ['GH_REPO']             # owner/repo
DATA_PATH          = 'data/ordini.json'

SKIP_EMAILS = {'ilciliegio', 'shop@', 'noreply', 'no-reply', 'fieramente',
               'sienawine', 'mailer-daemon', 'bounce', 'notification'}

# Quantificatori limitati (RFC 5321: local-part max 64, domain max 255) invece di
# '+' illimitato: senza il limite, un corpo email con un lungo blob di caratteri
# validi (base64, token) e nessun '@' fa scattare un backtracking O(n²) — la run
# del 03/09 si è impallata proprio qui (>30s) sull'ordine "Anne Apicella".
EMAIL_RE = r'\b[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,255}\.[A-Za-z]{2,6}\b'


# ── IMAP ────────────────────────────────────────────────────────────────────

def fetch_new_emails(since_date: datetime) -> list[dict]:
    """Connette a Gmail via IMAP, restituisce lista ordini grezzi."""
    since_str = since_date.strftime('%d-%b-%Y')   # es. "01-May-2026"

    # timeout sul socket + timeout "duro" via segnale (vedi _hard_timeout): senza,
    # una connessione/risposta IMAP che si blocca (rete, DNS, rate-limit Gmail, ecc.)
    # appende lo script all'infinito — il job GitHub Actions veniva poi ucciso solo
    # dal timeout di default di 6 ore, saltando tutti gli step successivi (incluso
    # SpedirePro) senza nessun errore visibile.
    print('Connessione a Gmail...')
    with _hard_timeout(60):
        mail = imaplib.IMAP4_SSL('imap.gmail.com', timeout=30)
        mail.login(GMAIL_USER, GMAIL_APP_PASSWORD)
        mail.select('inbox')
    print('Connesso. Cerco le email...')

    criteria = f'(SINCE {since_str} OR (OR SUBJECT "New Order" SUBJECT "New Paid Order") SUBJECT "Invio Ordine")'
    with _hard_timeout(60):
        _, nums = mail.search(None, criteria)

    orders = []
    for num in (nums[0] or b'').split():
        with _hard_timeout(30):
            _, data = mail.fetch(num, '(RFC822)')
        raw = data[0][1]
        msg = email.message_from_bytes(raw)
        print(f'    email size: {len(raw)} bytes, subject={_decode_header(msg.get("Subject",""))[:60]!r}')
        # Copre anche il parsing del PDF allegato (pdfplumber/pdfminer, noto per
        # potersi bloccare su PDF dalla struttura particolare) — non solo l'IMAP:
        # la run del 02/09 si è impallata qui, dopo 3 email lette correttamente,
        # non nella connessione.
        try:
            with _hard_timeout(30):
                order = _parse_email(msg)
        except ImapHardTimeout:
            subj = _decode_header(msg.get('Subject', ''))[:80]
            print(f'  ⚠ Parsing troppo lento (>30s), salto: {subj}')
            order = None
        if order:
            orders.append(order)
            print(f'  Trovato: {order["customerName"]} — {order.get("shipmentCode","?")} — €{order["amount"]}')

    mail.logout()
    return orders


def _decode_header(raw: str) -> str:
    parts = email.header.decode_header(raw or '')
    out = ''
    for part, enc in parts:
        if isinstance(part, bytes):
            out += part.decode(enc or 'utf-8', errors='replace')
        else:
            out += part
    return out


def _get_body_info(msg) -> tuple[str, list[str]]:
    """Restituisce (testo_body, lista_email_da_mailto_link)."""
    import html as _html
    t0 = time.monotonic()
    plain, html_src = '', ''
    n_parts = 0
    for part in msg.walk():
        n_parts += 1
        # i CSV per Mexal allegati alle mail d'ordine interne non fanno parte del testo della mail
        # (se un client li dichiarasse text/plain finirebbero nel corpo e il parsing darebbe campi sbagliati)
        if (part.get_filename() or '').lower().endswith('.csv'):
            continue
        ct = part.get_content_type()
        payload = part.get_payload(decode=True)
        if not payload:
            continue
        charset = part.get_content_charset() or 'utf-8'
        decoded = payload.decode(charset, errors='replace')
        if ct == 'text/plain':
            plain += decoded
        elif ct == 'text/html':
            html_src += decoded
    print(f'      [prof] walk+decode: {time.monotonic()-t0:.1f}s parts={n_parts} plain={len(plain)} html={len(html_src)}')

    # Estrae email da href="mailto:..." prima di strippare l'HTML
    t0 = time.monotonic()
    mailto_emails = re.findall(r'href=["\']mailto:([^"\'>\s]+)', html_src, re.I)
    print(f'      [prof] mailto regex: {time.monotonic()-t0:.1f}s')

    if plain:
        return plain, mailto_emails

    if html_src:
        t0 = time.monotonic()
        text = re.sub(r'<style[^>]*>.*?</style>', '', html_src, flags=re.S | re.I)
        text = re.sub(r'<script[^>]*>.*?</script>', '', text, flags=re.S | re.I)
        print(f'      [prof] strip style/script: {time.monotonic()-t0:.1f}s')
        # <td> e <th> → spazio (stessa riga), <tr> <br> <p> <div> → a capo
        t0 = time.monotonic()
        text = re.sub(r'<(?:br|p|div|tr|li|h\d)[^>]*/?>','\n', text, flags=re.I)
        text = re.sub(r'<(?:td|th)[^>]*>', ' ', text, flags=re.I)
        print(f'      [prof] block tags: {time.monotonic()-t0:.1f}s')
        t0 = time.monotonic()
        text = re.sub(r'<[^>]+>', '', text)
        print(f'      [prof] strip tags: {time.monotonic()-t0:.1f}s len={len(text)}')
        t0 = time.monotonic()
        text = _html.unescape(text)
        text = re.sub(r'[ \t]+', ' ', text)
        print(f'      [prof] unescape+collapse: {time.monotonic()-t0:.1f}s')
        return text.strip(), mailto_emails

    return '', mailto_emails


def _parse_body(text: str, mailto_emails: list[str] | None = None) -> dict:
    """Estrae campi ordine dal corpo email nel formato Il Ciliegio."""
    result = {}

    # Name    LISA CHRISTIAN
    m = re.search(r'^Name\s+(.+)$', text, re.M | re.I)
    if m:
        result['customerName'] = m.group(1).strip()

    # Email — stesso riga o riga successiva (celle HTML diventano righe separate)
    m = re.search(r'Email\s+([\w._%+\-]+@[\w.\-]+\.[a-zA-Z]{2,})', text, re.I)
    if not m:
        m = re.search(r'Email\s*\n\s*([\w._%+\-]+@[\w.\-]+\.[a-zA-Z]{2,})', text, re.I)
    if m:
        result['customerEmail'] = m.group(1).strip()
    elif mailto_emails:
        # Fallback: prima email da href="mailto:..." non di sistema
        customer_email = next(
            (e for e in mailto_emails if not any(s in e.lower() for s in SKIP_EMAILS)), ''
        )
        if customer_email:
            result['customerEmail'] = customer_email
    if not result.get('customerEmail'):
        # Ultimo fallback: prima email qualsiasi nel testo
        all_emails = re.findall(EMAIL_RE, text)
        result['customerEmail'] = next(
            (e for e in all_emails if not any(s in e.lower() for s in SKIP_EMAILS)), ''
        )

    # Phone    +1 2148035455
    m = re.search(r'Phone\s+(\+?[\d\s\-().]+?)(?:\n|$)', text, re.I)
    if m:
        phone = re.sub(r'[^\d+]', '', m.group(1))
        if len(phone) >= 7:
            result['customerPhone'] = phone

    # Address    1313 RIO GRANDE DR, 75013 ALLEN, TEXAS (COLLIN COUNTY)
    m = re.search(r'Address\s+(.+?)(?:\n|$)', text, re.I)
    if m:
        result['shippingAddress'] = m.group(1).strip()

    # FINAL TOTAL: €124.40
    m = re.search(r'FINAL\s+TOTAL\s*:\s*[€$£]?\s*([\d,.]+)', text, re.I)
    if m:
        try:
            amount = _parse_amount(m.group(1))
            if amount > 0:
                result['amount'] = amount
        except ValueError:
            pass

    # Shipping type: "Shipping (USA Wine Standard)" o "Shipping (... Express ...)"
    m = re.search(r'Shipping\s*\([^)]*?(Standard|Express)[^)]*\)', text, re.I)
    if m:
        result['shippingType'] = m.group(1).lower()

    # PRODUCTS: righe tipo "3x Brunello 2018 (€87.00)" o "2x Free Gift (FREE GIFT)"
    products = []
    for pm in re.finditer(r'^\s*(\d+)\s*x\s+(.+?)\s*\(([^)]*)\)\s*$', text, re.M | re.I):
        qty = int(pm.group(1))
        desc = pm.group(2).strip()
        price_m = re.search(r'(\d+(?:[.,]\d+)?)', pm.group(3))
        unit_price = _parse_amount(price_m.group(1)) if price_m else 0.0
        products.append({'description': desc, 'qty': qty, 'value': round(qty * unit_price, 2)})
    if products:
        result['products'] = products

    # Import Duties (10%): €11.20
    m = re.search(r'Import\s+Duties[^:]*:\s*[€$£]?\s*([\d.,]+)', text, re.I)
    if m:
        try:
            result['customsDuties'] = _parse_amount(m.group(1))
        except ValueError:
            pass

    # Shipping (...): €35.00 — costo di spedizione addebitato al cliente
    m = re.search(r'Shipping\s*\([^)]*\)\s*:\s*[€$£]?\s*([\d.,]+)', text, re.I)
    if m:
        try:
            result['shippingCostCustomer'] = _parse_amount(m.group(1))
        except ValueError:
            pass

    return result


def _parse_amount(raw: str) -> float:
    """Importo con separatori misti: '171,15' / '234.35' / '1,013.10' / '1.013,10' / '1,013'.
    Prima si faceva solo replace(',', '.'): '1,013.10' diventava '1.013.10' -> ValueError e il totale
    restava a 0 (ordine Cole #1469, 12/10/2026, totale sopra i 1.000 EUR)."""
    raw = raw.strip().strip('.,')
    if ',' in raw and '.' in raw:
        if raw.rfind(',') > raw.rfind('.'):          # 1.013,10 (formato europeo)
            raw = raw.replace('.', '').replace(',', '.')
        else:                                         # 1,013.10 (formato inglese)
            raw = raw.replace(',', '')
    elif ',' in raw:
        head, _, tail = raw.rpartition(',')
        raw = head.replace(',', '') + tail if (len(tail) == 3 and head) else raw.replace(',', '.')
    elif raw.count('.') > 1:
        head, _, tail = raw.rpartition('.')
        raw = head.replace('.', '') + '.' + tail
    return float(raw)


def _parse_shop_order_body(text: str) -> dict:
    """Estrae i campi ordine dal corpo email del negozio online (Azienda Agricola Il Ciliegio).
    Formato lineare senza PDF: indirizzi fatturazione/spedizione, pagamento, corriere, totali."""
    result = {}
    print(f'      [prof] parse_shop_order_body: text_len={len(text)}')

    # Ordine #1390 / Order #1412
    t0 = time.monotonic()
    m = re.search(r'(?:Ordine|Order)\s*#\s*(\d+)', text, re.I)
    if m:
        result['orderNumber'] = '#' + m.group(1)
    print(f'      [prof] orderNumber: {time.monotonic()-t0:.1f}s')

    # Email cliente: prima email non di sistema nel corpo
    t0 = time.monotonic()
    all_emails = re.findall(EMAIL_RE, text)
    customer_email = next(
        (e for e in all_emails if not any(s in e.lower() for s in SKIP_EMAILS)), ''
    )
    if customer_email:
        result['customerEmail'] = customer_email
    print(f'      [prof] email: {time.monotonic()-t0:.1f}s')

    # Telefono: cifre subito prima dell'etichetta indirizzo di spedizione (cella affiancata)
    # Le email "Shop Online" sono localizzate nella lingua del cliente: etichette IT o EN
    t0 = time.monotonic()
    m = re.search(r'(\d{8,15})\s+(?:Indirizzo\s+di\s+Spedizione|Shipping\s+[Aa]ddress)', text, re.I)
    if m:
        result['customerPhone'] = m.group(1)
    print(f'      [prof] phone: {time.monotonic()-t0:.1f}s')

    # Nome destinatario + indirizzo: blocco subito sotto l'etichetta indirizzo di spedizione.
    # Estratto riga per riga invece che con un'unica regex multi-riga: il pattern
    # precedente (gruppi annidati ripetuti '(?:[^\n]+\n?)+?' + lookahead multi-alternativa)
    # andava in backtracking esponenziale su alcuni corpi email — bloccava il parsing
    # per >30s sull'ordine "Anne Apicella" (03/09) pur con un testo di soli 1491
    # caratteri, escludendo che fosse solo lentezza dovuta alla dimensione. Uno split
    # per riga + scansione lineare è intrinsecamente O(n), niente da tracciare.
    t0 = time.monotonic()
    m_addr_label = re.search(r'(?:Indirizzo\s+di\s+Spedizione|Shipping\s+[Aa]ddress)\s*\n', text, re.I)
    if m_addr_label:
        stop_re = re.compile(
            r'^\s*(?:Tipo\s+di\s+Pagamento|Payment\s+type|Tipo\s+di\s+Spedizione|Shipping\s+type|DATI\s+ARTICOLO)',
            re.I
        )
        lines_after = text[m_addr_label.end():].split('\n')
        idx = 0
        while idx < len(lines_after) and not lines_after[idx].strip():
            idx += 1
        if idx < len(lines_after):
            name_line = lines_after[idx]
            rest_lines = []
            for line in lines_after[idx + 1:]:
                if stop_re.match(line):
                    break
                rest_lines.append(line)
            result['customerName'] = name_line.strip()
            addr_lines = [l.strip() for l in rest_lines if l.strip()]
            if addr_lines:
                result['shippingAddress'] = ', '.join(addr_lines)
    print(f'      [prof] address: {time.monotonic()-t0:.1f}s')

    # Tipo di pagamento (es. PAYPAL, CARTE DI CREDITO/BANCOMAT) — sequenza di parole in
    # maiuscolo dopo l'etichetta. (?i:...) limita l'insensibilità al maiuscolo/minuscolo
    # solo all'etichetta, cosicché [A-Z]{2,} catturi solo il valore realmente in maiuscolo
    # (es. si ferma prima di "Tipo di Spedizione" / "Shipping type")
    t0 = time.monotonic()
    m = re.search(r'(?i:Tipo\s+di\s+Pagamento|Payment\s+type)\s*\n?\s*([A-Z]{2,}(?:[\s/]+[A-Z]{2,})*)', text)
    if m:
        result['paymentType'] = m.group(1).strip().title()
    print(f'      [prof] paymentType: {time.monotonic()-t0:.1f}s')

    # Corriere / tipo di spedizione (es. CORRIERE ITALIA, U.S.A. Wine CORRIERE STD)
    # Non mappiamo tutti i nomi corriere: se compare "STD"/"EXPR" la spedizione è
    # standard/express, e il corriere fisso Italia è sempre standard.
    t0 = time.monotonic()
    m = re.search(r'(?i:Tipo\s+di\s+Spedizione|Shipping\s+type)\s*\n?\s*([^\n]+)', text)
    if m:
        raw_ship = m.group(1).strip()
        result['carrier'] = re.sub(r'^[\s\-–]+', '', raw_ship).title()
        if re.search(r'\bSTD\b', raw_ship, re.I):
            result['shippingType'] = 'standard'
        elif re.search(r'\bEXPR', raw_ship, re.I):
            result['shippingType'] = 'express'
        elif 'italia' in raw_ship.lower():
            result['shippingType'] = 'standard'
    print(f'      [prof] carrier: {time.monotonic()-t0:.1f}s')

    # Totale Ordine    171,15 €  /  Total Order    €234.35
    # il simbolo € può precedere o seguire l'importo a seconda della lingua dell'email
    t0 = time.monotonic()
    m = re.search(r'(?:Totale\s+Ordine|Total\s+Order)\s+(?:€\s*([\d.,]+)|([\d.,]+)\s*€)', text, re.I)
    if m:
        raw = m.group(1) or m.group(2)
        try:
            amount = _parse_amount(raw)
            if amount > 0:
                result['amount'] = amount
        except ValueError:
            pass
    print(f'      [prof] amount: {time.monotonic()-t0:.1f}s')

    # Articoli ordinati: blocchi "Article/Articolo: NOME ... Code/Codice NNNNN ...
    # Quantity/Qta N ... Total row/Totale Riga €Y". Le email sono localizzate nella
    # lingua del cliente (etichette IT o EN, come per gli altri campi sopra).
    # Le righe accessorie (dazi, spese varie) sono anch'esse un "Article:" ma senza
    # un "Code" numerico: è così che si distinguono dai veri articoli di vino.
    t0 = time.monotonic()
    products = []
    duties = 0.0
    blocks = re.split(r'(?=(?:Article|Articolo)\s*:)', text, flags=re.I)
    print(f'      [prof] products split: {time.monotonic()-t0:.1f}s n_blocks={len(blocks)}')
    t0 = time.monotonic()
    for i, block in enumerate(blocks[1:]):
        m_name = re.match(r'(?:Article|Articolo)\s*:\s*(.+)', block, re.I)
        if not m_name:
            continue
        name = m_name.group(1).strip()
        has_code = bool(re.search(r'\b(?:Code|Codice)\s+\d', block, re.I))
        m_qty = re.search(r'(?:Quantity|Qt[aà])\s+(\d+)', block, re.I)
        qty = int(m_qty.group(1)) if m_qty else 1
        m_tot = re.search(r'(?:Total\s+row|Totale\s+Riga)\s*\n?\s*€?\s*([\d.,]+)', block, re.I)
        value = _parse_amount(m_tot.group(1)) if m_tot else 0.0
        if has_code:
            products.append({'description': name, 'qty': qty, 'value': value})
        elif re.search(r'\bTAX\b|DAZI|DAZIO|DUTY|DOGAN', name, re.I):
            duties += value
    print(f'      [prof] products loop: {time.monotonic()-t0:.1f}s')
    if products:
        result['products'] = products
    if duties > 0:
        result['customsDuties'] = round(duties, 2)

    # Transport expenses/Spese Trasporto    €75.00 — costo di spedizione reale pagato
    # dal cliente (distinto dalle eventuali righe pseudo-articolo tra quelle sopra,
    # che sono importi diversi/parziali e non il costo di trasporto effettivo)
    t0 = time.monotonic()
    m = re.search(r'(?:Transport\s+expenses|Spese\s+(?:di\s+)?Trasporto)\s+€?\s*([\d.,]+)', text, re.I)
    if m:
        try:
            result['shippingCostCustomer'] = _parse_amount(m.group(1))
        except ValueError:
            pass
    print(f'      [prof] transport: {time.monotonic()-t0:.1f}s')

    return result


def _parse_marketing_consent(text: str) -> dict | None:
    """Legge la riga "Marketing consent" della mail interna dello shop (v136, 14/12/2026).
    Ritorna {'consent': True, 'date': ISO, 'textVersion': 'v1'} solo se il cliente ha spuntato la casella;
    None se manca la riga (mail vecchie) o se il consenso e' NO."""
    m = re.search(r'Marketing\s+consent\s*:?\s*(YES|NO)\b(?:\s*\|\s*([0-9T:.\-]+Z?)\s*\|\s*(v\d+))?', text or '', re.I)
    if not m or m.group(1).upper() != 'YES':
        return None
    return {'consent': True, 'date': m.group(2) or '', 'textVersion': m.group(3) or ''}


def _parse_email(msg) -> dict | None:
    subject_raw = _decode_header(msg.get('Subject', ''))
    date_raw    = msg.get('Date', '')
    msg_id      = msg.get('Message-ID', '').strip()

    subject = re.sub(r'^(I:|Fw:|Fwd:|R:|Re:|Inoltrato:)\s+', '', subject_raw, flags=re.I).strip()

    try:
        from email.utils import parsedate_to_datetime
        order_date = int(parsedate_to_datetime(date_raw).timestamp() * 1000)
    except Exception:
        order_date = int(datetime.now(timezone.utc).timestamp() * 1000)

    # ── Ordini "Shop Online" (Azienda Agricola Il Ciliegio — corriere italiano, niente PDF) ──
    m_shop = re.match(r'Invio\s+Ordine\s+Azienda\s+Agricola\s+Il\s+Ciliegio\s+(.+)$', subject, re.I)
    if m_shop:
        body_text, _ = _get_body_info(msg)
        shop_fields = _parse_shop_order_body(body_text)
        carrier = shop_fields.get('carrier') or 'Corriere Italia'
        shipping_type = shop_fields.get('shippingType')
        if not shipping_type and 'italia' in carrier.lower():
            shipping_type = 'standard'
        return {
            'customerName':    shop_fields.get('customerName') or m_shop.group(1).strip(),
            'amount':          shop_fields.get('amount', 0.0),
            'currency':        'EUR',
            'orderDate':       order_date,
            'emailSubject':    subject,
            'gmailMessageId':  msg_id,
            'customerEmail':   shop_fields.get('customerEmail', ''),
            'customerPhone':   shop_fields.get('customerPhone', ''),
            'shipmentCode':    '',
            'shippingAddress': shop_fields.get('shippingAddress', ''),
            'numberOfCartons': None,
            'shippingType':    shipping_type,
            'source':          'shop',
            'orderNumber':     shop_fields.get('orderNumber', ''),
            'paymentType':     shop_fields.get('paymentType', ''),
            'carrier':         carrier,
            'products':              shop_fields.get('products', []),
            'customsDuties':         shop_fields.get('customsDuties'),
            'shippingCostCustomer':  shop_fields.get('shippingCostCustomer'),
        }

    # Supporta sia "New Order" che "New Paid Order"; amount opzionale nel soggetto
    m = re.search(
        r'New(?:\s+Paid)?\s+Order(?:\s+[TA]\d+)?\s*[—\-–]+\s*(.+?)(?:\s*[—\-–]+\s*([\d.,]+)\s*(EUR|USD|GBP)?)?$',
        subject, re.I
    )
    if not m:
        return None

    customer_name = m.group(1).strip()
    amount        = _parse_amount(m.group(2)) if m.group(2) else 0.0
    currency      = (m.group(3) or 'EUR').upper()

    # Corpo email
    body_text, mailto_emails = _get_body_info(msg)
    body_fields = _parse_body(body_text, mailto_emails)
    marketing = _parse_marketing_consent(body_text)

    # Allegato PDF
    pdf_bytes = None
    for part in msg.walk():
        if part.get_content_type() == 'application/pdf':
            pdf_bytes = part.get_payload(decode=True)
            break

    order = {
        'customerName':    body_fields.get('customerName') or customer_name,
        'amount':          amount,
        'currency':        currency,
        'orderDate':       order_date,
        'emailSubject':    subject,
        'gmailMessageId':  msg_id,
        'customerEmail':   body_fields.get('customerEmail', ''),
        'customerPhone':   body_fields.get('customerPhone', ''),
        'shipmentCode':    '',
        'shippingAddress': body_fields.get('shippingAddress', ''),
        'numberOfCartons': None,
        'shippingType':    body_fields.get('shippingType'),
        'products':              body_fields.get('products', []),
        'customsDuties':         body_fields.get('customsDuties'),
        'shippingCostCustomer':  body_fields.get('shippingCostCustomer'),
    }
    if marketing:
        order['marketingConsent'] = marketing

    # Amount: body ha priorità su soggetto se soggetto = 0
    if body_fields.get('amount') and order['amount'] == 0.0:
        order['amount'] = body_fields['amount']

    # PDF: ha priorità su body per i campi che contiene
    if pdf_bytes:
        pdf_fields = parse_fieramente_pdf(pdf_bytes)
        order.update({k: v for k, v in pdf_fields.items() if v is not None and v != ''})
    else:
        print(f'    ⚠ Nessun PDF — dati da corpo email')

    return order


# ── PDF parsing (Fieramente Merchant Order Sheet) ───────────────────────────

def parse_fieramente_pdf(pdf_bytes: bytes) -> dict:
    try:
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            page = pdf.pages[0]
            text = page.extract_text(x_tolerance=3, y_tolerance=3) or ''
    except Exception as e:
        print(f'    ⚠ Errore lettura PDF: {e}')
        return {}

    # pdfplumber spesso non riesce a leggere il CONTENUTO dei campi-modulo che
    # buildMosPdf (create-notification.js) compila via pdf-lib — vede solo le
    # etichette statiche del template PDF. Risultato: after('ADDRESS') finisce
    # per catturare come "valore" la prossima etichetta (es. 'CITY'), non il
    # dato vero del cliente — e quella spazzatura sovrascriveva l'indirizzo
    # corretto già preso dal corpo email (order.update() in _parse_email dà
    # priorità ai campi del PDF quando non sono vuoti).
    _LABEL_WORDS = {
        'SHIPMENT', 'CODE', 'NAME', 'ADDRESS', 'CITY', 'ZIP', 'STATE', 'COUNTRY',
        'PHONE', 'EMAIL', 'NUMBER', 'OF', 'CARTONS', 'SHIPPING', 'INSTRUCTIONS',
        'TOTAL', 'CHARGES',
    }

    def _looks_like_label(value: str) -> bool:
        words = re.sub(r'[^A-Za-z\s]', ' ', value).upper().split()
        return bool(words) and all(w in _LABEL_WORDS for w in words)

    def after(label: str) -> str:
        """Valore sulla riga successiva all'etichetta."""
        pattern = label.replace(' ', r'\s+') + r'\s*\n\s*([^\n]+)'
        m = re.search(pattern, text, re.I)
        value = m.group(1).strip() if m else ''
        return '' if _looks_like_label(value) else value

    def inline(label: str) -> str:
        """Valore sulla stessa riga dell'etichetta (dopo spazio)."""
        pattern = label.replace(' ', r'\s+') + r'\s+([^\n]+)'
        m = re.search(pattern, text, re.I)
        value = m.group(1).strip() if m else ''
        return '' if _looks_like_label(value) else value

    # SHIPMENT CODE (potrebbe essere sulla stessa riga o sulla successiva)
    shipment_code = after('SHIPMENT CODE') or inline('SHIPMENT CODE')
    # Rimuove testo spurio: deve essere solo lettere maiuscole
    if shipment_code:
        m = re.match(r'^([A-Z]+)', shipment_code)
        shipment_code = m.group(1) if m else ''

    # EMAIL: prima email non di sistema
    all_emails = re.findall(EMAIL_RE, text)
    customer_email = next(
        (e for e in all_emails if not any(s in e.lower() for s in SKIP_EMAILS)),
        ''
    )

    # PHONE
    customer_phone = after('PHONE') or inline('PHONE')
    # Normalizza: mantieni solo cifre e +
    if customer_phone:
        customer_phone = re.sub(r'[^\d+]', '', customer_phone)

    # INDIRIZZO COMPLETO
    address = after('ADDRESS')
    city    = after('CITY')
    zip_code = after('ZIP CODE') or after('ZIP')
    state   = after('STATE / COUNTRY') or after('STATE/COUNTRY') or after('STATE')
    shipping_address = ', '.join(filter(None, [address, city, zip_code, state]))

    # NUMBER OF CARTONS
    m = re.search(r'NUMBER\s+OF\s+CARTONS\s*[\n\s]+(\d+)', text, re.I)
    number_of_cartons = int(m.group(1)) if m else None

    # SHIPPING INSTRUCTIONS (STANDARD o EXPRESS 30)
    m_si = re.search(r'SHIPPING\s+INSTRUCTIONS\s*\n\s*([^\n]+)', text, re.I)
    shipping_instr = m_si.group(1).strip() if m_si else ''
    if 'EXPRESS' in shipping_instr.upper():
        shipping_type = 'express'
    elif 'STANDARD' in shipping_instr.upper():
        shipping_type = 'standard'
    else:
        shipping_type = None

    # TOTAL SHIPPING CHARGES — costo trasporto reale fatturato dal corriere (già scontato)
    shipping_cost_mos = None
    m_sc = re.search(r'TOTAL\s+SHIPPING\s+CHARGES\s*\n?\s*€?\s*([\d.,]+)', text, re.I)
    if m_sc:
        try:
            shipping_cost_mos = _parse_amount(m_sc.group(1))
        except ValueError:
            pass

    result = {
        'shipmentCode':      shipment_code,
        'customerEmail':     customer_email,
        'customerPhone':     customer_phone,
        'shippingAddress':   shipping_address,
        'numberOfCartons':   number_of_cartons,
        'shippingType':      shipping_type,
        'shippingCostMos':   shipping_cost_mos,
    }
    print(f'    PDF → code={shipment_code} email={customer_email} colli={number_of_cartons} tipo={shipping_type}')
    return result


# ── GitHub: leggi / scrivi ordini.json ──────────────────────────────────────

_GH_HEADERS = {
    'Authorization': f'token {GH_TOKEN}',
    'Accept':        'application/vnd.github.v3+json',
}


def load_ordini() -> tuple[dict, str | None]:
    url = f'https://api.github.com/repos/{GH_REPO}/contents/{DATA_PATH}'
    r = requests.get(url, headers=_GH_HEADERS, timeout=30)
    if r.status_code == 404:
        return {'orders': [], 'lastImportedAt': None}, None
    r.raise_for_status()
    data = r.json()
    content = base64.b64decode(data['content']).decode('utf-8')
    return json.loads(content), data['sha']


def save_ordini(db: dict, sha: str | None) -> None:
    url     = f'https://api.github.com/repos/{GH_REPO}/contents/{DATA_PATH}'
    content = base64.b64encode(
        json.dumps(db, ensure_ascii=False, indent=2).encode('utf-8')
    ).decode('utf-8')
    now_str = datetime.now().strftime('%d/%m/%Y %H:%M')
    body    = {'message': f'Import ordini — {now_str}', 'content': content}
    if sha:
        body['sha'] = sha
    r = requests.put(url, headers=_GH_HEADERS, json=body, timeout=30)
    r.raise_for_status()


# ── ID univoco ordine ────────────────────────────────────────────────────────

CLIENTI_PATH = 'data/clienti.json'


def register_marketing_clients(consents: list) -> None:
    """Clienti dello shop che hanno spuntato il consenso marketing (v136): li aggiunge/aggiorna in
    clienti.json insieme ai clienti Spotty. Rilegge il file fresco, non tocca mai chi e' blacklisted
    (disiscritto) e non blocca mai l'import degli ordini (errori solo in log)."""
    if not consents:
        return
    try:
        url = f'https://api.github.com/repos/{GH_REPO}/contents/{CLIENTI_PATH}'
        r = requests.get(url, headers=_GH_HEADERS, timeout=30)
        r.raise_for_status()
        meta = r.json()
        raw = meta.get('content', '').replace('\n', '')
        if raw:
            db = json.loads(base64.b64decode(raw).decode('utf-8'))
        else:
            r2 = requests.get(meta['download_url'], headers=_GH_HEADERS, timeout=60)
            r2.raise_for_status()
            db = r2.json()
        sha = meta['sha']
        contacts = db.setdefault('contacts', [])
        by_email = {(c.get('email') or '').strip().lower(): c for c in contacts}
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
        changed = 0
        for o in consents:
            em = (o.get('customerEmail') or '').strip().lower()
            if not em:
                continue
            mk = o['marketingConsent']
            proof = {'source': 'shop', 'date': mk.get('date') or datetime.now(timezone.utc).isoformat(),
                     'textVersion': mk.get('textVersion', ''), 'orderNumber': o.get('orderNumber', '')}
            c = by_email.get(em)
            if c is not None:
                if c.get('blacklisted'):
                    print(f'  ⚠ consenso shop di {em}: contatto in blacklist/disiscritto, non modificato')
                    continue
                c['marketingConsent'] = proof
                c['updatedAt'] = now_ms
                changed += 1
                print(f'  ✓ consenso marketing registrato su contatto esistente: {em}')
                continue
            parts = (o.get('customerName') or '').strip().split()
            first = parts[0].title() if parts else ''
            last = ' '.join(parts[1:]).title() if len(parts) > 1 else ''
            contacts.append({
                'id': 'cli_' + ''.join(random.choices('0123456789abcdef', k=10)),
                'company': (o.get('customerName') or '').strip().title(), 'firstName': first, 'lastName': last,
                'nome': first, 'cognome': last, 'email': em, 'country': '', 'shippable': True,
                'quality': 'valid', 'qualityFlags': [], 'registeredAt': o.get('orderDate') or now_ms,
                'importedAt': now_ms, 'source': 'shop', 'waveStatus': None, 'emailsSent': [],
                'blacklisted': False, 'notes': '', 'status': 'new', 'marketingConsent': proof,
            })
            changed += 1
            print(f'  + nuovo contatto marketing da shop: {em}')
        if changed:
            body = {'message': f'Consenso marketing da shop — {changed} contatti',
                    'content': base64.b64encode(json.dumps(db, ensure_ascii=False, indent=2).encode('utf-8')).decode('utf-8'),
                    'sha': sha}
            rp = requests.put(url, headers=_GH_HEADERS, json=body, timeout=60)
            rp.raise_for_status()
            print(f'✓ clienti.json aggiornato ({changed} consensi shop)')
    except Exception as e:
        print(f'⚠ registro consensi marketing fallito (ordini NON toccati): {e}')


def detect_language(shipping_address: str) -> str:
    """Lingua email cliente: 'it' se l'indirizzo di spedizione è in Italia, altrimenti 'en'.
    Solo un default — modificabile a mano dal CRM (es. clienti esteri sullo Shop Online)."""
    addr = (shipping_address or '').lower()
    if 'italy' in addr or 'italia' in addr:
        return 'it'
    return 'en'


def uid_ord() -> str:
    ts   = int(datetime.now(timezone.utc).timestamp() * 1000)
    b36  = ''
    n    = ts
    chars = '0123456789abcdefghijklmnopqrstuvwxyz'
    while n:
        b36 = chars[n % 36] + b36
        n //= 36
    rnd = ''.join(random.choices(string.ascii_lowercase + string.digits, k=4))
    return f'ord_{b36}{rnd}'


# ── Main ─────────────────────────────────────────────────────────────────────

def main():
    print('=== Import Ordini da Gmail ===')

    # Carica ordini esistenti
    db, sha = load_ordini()
    existing = db.get('orders', [])
    print(f'Ordini esistenti: {len(existing)}')

    # Data di partenza: lastImportedAt - 1 giorno, o ultimi 30 giorni
    if db.get('lastImportedAt'):
        from_dt = datetime.fromtimestamp(db['lastImportedAt'] / 1000, tz=timezone.utc) - timedelta(days=1)
    else:
        from_dt = datetime.now(timezone.utc) - timedelta(days=30)

    _force = os.environ.get('IMPORT_FROM_DATE', '').strip()
    if _force:
        from_dt = datetime.strptime(_force, '%Y-%m-%d').replace(tzinfo=timezone.utc)

    print(f'Cerco email dal: {from_dt.strftime("%d/%m/%Y")}')

    # Fetch da Gmail
    new_orders_raw = fetch_new_emails(from_dt)
    print(f'Email trovate: {len(new_orders_raw)}')

    # Dedup e costruzione record
    imported = 0
    patched  = 0
    marketing_new = []
    now_ms   = int(datetime.now(timezone.utc).timestamp() * 1000)

    # Campi che aggiorniamo se mancanti su ordini già presenti
    PATCHABLE = ('customerEmail', 'customerPhone', 'shippingType', 'shippingAddress', 'shipmentCode',
                 'orderNumber', 'paymentType', 'carrier',
                 'products', 'customsDuties', 'shippingCostCustomer', 'shippingCostMos')

    for o in new_orders_raw:
        # Stesso oggetto mail = stesso ordine SOLO se le date sono vicine (inoltri/ripetizioni
        # della stessa mail). L'oggetto degli ordini Shop Online contiene solo il nome del cliente
        # ("Invio Ordine ... ASHLEIGH COLE"): senza il limite di date, il secondo ordine di un cliente
        # già presente (12/10/2026, Ashleigh Cole, primo ordine 18/06) veniva scartato come duplicato
        # e non arrivava mai il MOS.
        SAME_SUBJECT_WINDOW_MS = 3 * 24 * 3600 * 1000
        # Eccezione (13/10/2026, Loriano Campinoti, due ordini in 20 minuti): se entrambi gli importi
        # sono noti e diversi, sono due ordini distinti anche con lo stesso oggetto.
        def _same_subject_same_order(ex):
            if ex.get('emailSubject') != o.get('emailSubject'):
                return False
            if abs((ex.get('orderDate') or 0) - (o.get('orderDate') or 0)) > SAME_SUBJECT_WINDOW_MS:
                return False
            a, b = ex.get('amount') or 0, o.get('amount') or 0
            if a > 0 and b > 0 and abs(a - b) > 0.005:
                return False
            return True

        existing_rec = next(
            (ex for ex in existing if
             (ex.get('gmailMessageId') and ex['gmailMessageId'] == o['gmailMessageId'])
             or _same_subject_same_order(ex)),
            None
        )

        if existing_rec:
            # Aggiorna i campi vuoti senza toccare il resto
            updated_fields = []
            for field in PATCHABLE:
                if not existing_rec.get(field) and o.get(field):
                    existing_rec[field] = o[field]
                    updated_fields.append(field)
            if existing_rec.get('amount', 0) == 0 and o.get('amount', 0) > 0:
                existing_rec['amount'] = o['amount']
                updated_fields.append('amount')
            if not existing_rec.get('language') and existing_rec.get('shippingAddress'):
                existing_rec['language'] = detect_language(existing_rec['shippingAddress'])
                updated_fields.append('language')
            if updated_fields:
                existing_rec['updatedAt'] = now_ms
                patched += 1
                print(f'  ↻ {existing_rec["customerName"]}: aggiornato {", ".join(updated_fields)}')
            else:
                print(f'  Skip (già completo): {existing_rec["customerName"]}')
            continue

        record = {
            'id':              uid_ord(),
            'customerName':    o['customerName'],
            'customerEmail':   o.get('customerEmail', ''),
            'customerPhone':   o.get('customerPhone', ''),
            'amount':          o['amount'],
            'currency':        o['currency'],
            'orderDate':       o['orderDate'],
            'emailSubject':    o.get('emailSubject', ''),
            'shipmentCode':    o.get('shipmentCode', ''),
            'shippingAddress': o.get('shippingAddress', ''),
            'numberOfCartons': o.get('numberOfCartons'),
            'shippingType':    o.get('shippingType', None),
            'gmailMessageId':  o.get('gmailMessageId', ''),
            'trackingNumber':  '',
            'carrier':         o.get('carrier', 'MBE'),
            'products':              o.get('products', []),
            'customsDuties':         o.get('customsDuties'),
            'shippingCostCustomer':  o.get('shippingCostCustomer'),
            'shippingCostMos':       o.get('shippingCostMos'),
            'source':          o.get('source', 'fieramente'),
            'language':        detect_language(o.get('shippingAddress', '')),
            'orderNumber':     o.get('orderNumber', ''),
            'paymentType':     o.get('paymentType', ''),
            'shippingDate':    None,
            'status':          'preparazione',
            'statusHistory':   [{'status': 'preparazione', 'date': now_ms,
                                  'note': 'Importato da Gmail (GitHub Actions)'}],
            'emailsSent':      [],
            'notes':           '',
            'createdAt':       now_ms,
            'updatedAt':       now_ms,
        }
        if o.get('marketingConsent'):
            record['marketingConsent'] = o['marketingConsent']
            marketing_new.append(record)
        existing.insert(0, record)
        imported += 1
        print(f'  + {o["customerName"]} — {o.get("shipmentCode","?")} — €{o["amount"]}')

    if imported > 0 or patched > 0:
        db['orders']         = existing
        db['lastImportedAt'] = now_ms
        save_ordini(db, sha)
        print(f'\n✓ {imported} nuovi ordini, {patched} aggiornati.')
        register_marketing_clients(marketing_new)
    else:
        print('\nNessun nuovo ordine da importare.')


if __name__ == '__main__':
    main()
