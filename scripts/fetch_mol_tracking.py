"""
Numeri UPS da MBE Online (MOL) — Il Ciliegio CRM

Scopo unico: agli ordini aperti SENZA numero di tracking aggiunge quello trovato su MBE Online.
Stati, anagrafiche e ordini nuovi NON vengono toccati: gli stati di MOL sono inaffidabili
(30/12/2026: "non consegnato" anche per spedizioni di mesi prima), li legge 17Track da UPS.

`trackingAddedAt` segna quando è arrivato il numero: se il pacco risulta consegnato PRIMA di allora,
send_reminders.py non manda al cliente la mail "consegnato".

Il repo è pubblico: nel log solo codici ordine, mai nomi o indirizzi.
"""
import base64
import json
import os
import re
import unicodedata
from datetime import datetime, timedelta, timezone

import requests

GH_TOKEN = os.environ['GH_TOKEN']
GH_REPO  = os.environ['GH_REPO']
URL      = f'https://api.github.com/repos/{GH_REPO}/contents/data/ordini.json'
HEADERS  = {'Authorization': f'token {GH_TOKEN}', 'Accept': 'application/vnd.github+json'}
CHIUSI   = {'consegnato', 'annullato'}


def chiave_nome(nome):
    """Nome senza accenti, punteggiatura, titoli e ordine delle parole: 'NINA H. VESTAL' = 'Nina H Vestal'."""
    s = unicodedata.normalize('NFKD', nome or '').encode('ascii', 'ignore').decode().lower()
    return ' '.join(sorted(w for w in re.findall(r'[a-z]+', s) if w not in ('mr', 'mrs', 'ms', 'dr')))


def data_spedizione(s):
    return str(s.get('shipmentDate') or s.get('creationDate') or '')[:10]


def abbina(orders, shipments, now_ms):
    """Aggiorna gli ordini sul posto e restituisce quelli modificati."""
    usati = {(o.get('trackingNumber') or '').strip().upper() for o in orders}
    per_nome = {}
    for s in {str(s.get('mbeTracking') or s.get('id')): s for s in shipments}.values():
        per_nome.setdefault(chiave_nome((s.get('addressTo') or {}).get('companyName')), []).append(s)

    fatti = []
    # Prima gli ordini più vecchi: a chi ha due ordini aperti va la spedizione più vecchia compatibile
    for o in sorted(orders, key=lambda o: o.get('orderDate') or 0):
        if o.get('status') in CHIUSI or (o.get('trackingNumber') or '').strip():
            continue
        nome, ordine_ms = chiave_nome(o.get('customerName')), o.get('orderDate')
        if not nome or not isinstance(ordine_ms, (int, float)):
            continue
        # Mai una spedizione partita prima dell'ordine (cliente che riordina)
        limite = (datetime.fromtimestamp(ordine_ms / 1000, timezone.utc) - timedelta(days=7)).strftime('%Y-%m-%d')
        buone = sorted((s for s in per_nome.get(nome, [])
                        if data_spedizione(s) >= limite
                        and (s.get('shipmentTrackingNumber') or '').strip()
                        and s['shipmentTrackingNumber'].strip().upper() not in usati),
                       key=data_spedizione)
        if not buone:
            continue
        s = buone[0]
        numero = s['shipmentTrackingNumber'].strip().upper()
        usati.add(numero)
        o['trackingNumber']    = numero
        o['mbeTrackingNumber'] = s.get('mbeTracking', '')
        o['carrier']           = s.get('courierName') or 'UPS'
        if not o.get('shippingDate'):
            o['shippingDate'] = data_spedizione(s)
        o['trackingAddedAt'] = o['updatedAt'] = now_ms
        fatti.append(o)
    return fatti


def leggi():
    r = requests.get(URL, headers=HEADERS, timeout=60)
    r.raise_for_status()
    sha = r.json()['sha']
    raw = requests.get(URL, headers={**HEADERS, 'Accept': 'application/vnd.github.raw+json'}, timeout=60)
    raw.raise_for_status()
    return raw.json(), sha


def main():
    print('=== Numeri UPS da MBE Online ===')
    db, _ = leggi()
    mancanti = [o for o in db.get('orders', [])
                if o.get('status') not in CHIUSI and not (o.get('trackingNumber') or '').strip()]
    print(f'Ordini aperti senza numero: {len(mancanti)}')
    if not mancanti:
        return  # niente login inutili

    import fetch_mbe_tracking as mbe
    shipments = mbe.fetch_all_shipments(mbe.get_token())

    db, sha = leggi()  # riletto dopo il login, che dura un po'
    fatti = abbina(db.get('orders', []), shipments, int(datetime.now(timezone.utc).timestamp() * 1000))
    for o in fatti:
        print(f"  + {o.get('shipmentCode') or o.get('orderNumber') or o.get('id')}: numero aggiunto")
    if not fatti:
        print('Nessun numero nuovo.')
        return
    content = base64.b64encode(json.dumps(db, ensure_ascii=False, indent=2).encode()).decode()
    requests.put(URL, headers=HEADERS, timeout=60,
                 json={'message': f'MBE Online: {len(fatti)} numeri di tracking', 'content': content, 'sha': sha}
                 ).raise_for_status()
    print(f'✓ {len(fatti)} numeri salvati.')


if __name__ == '__main__':
    main()
