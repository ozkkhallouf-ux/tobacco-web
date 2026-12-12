#!/usr/bin/env python3
"""Edari import generator (Ameen -> Edari), file-output only.

It reads local JSON/CSV pulls and writes CSV (and optionally XLSX) files that an operator
then enters through the Edari UI. It never connects to Ameen, Edari, NexusDB or Supabase, and
it refuses to write under C:\\Edari429.

Fixes over the earlier lab generator (jr93 / jr93_lab):
  * box mapping per owner decision: Ameen 133 -> Edari 136 only (no run option changes it)
  * no same-code fallback: every Ameen account must be in the built-in decided map or in the
    owner-verified --account-map file; anything else is fatal and stops the export
  * original currency kept: Curr=2 + SYP amount + actual Ameen rate (Equal = USD per SYP)
    only where the Edari account is a SYP account (Acur '2'); SYP lines without a rate are fatal
  * cash received on cash bills is generated per bill (box + discount 34 / party)
  * duplicate payments: a bill whose box+party lines already exist in Edari (same date, account,
    direction, amount) is flagged FIRSTPAY-DUP and not emitted; box side alone -> HOLD-REVIEW, not emitted
  * discount (Ameen 43) -> Edari 34; rounding residual -> separate 34 line tagged 'rounding'
  * per bill: internal total, gross (41/42) and inventory (31/1241) reconciliation
  * duplicate import guard: per-document Ref, checked against Edari Ref/Remarks/BillNum
  * no plug: unbalanced document, unmapped account, sales/cost account in output -> fatal
"""
import argparse
import collections
import csv
import json
import os
import sys

# Owner decisions only. Ameen 133 -> Edari 136 is fixed by decision; changing it needs a new decision
# and a code change reviewed on a PR, never a run-time option.
BOX = {'131': '135', '132': '132', '133': '136', '134': '134', '135': '4113', '137': '137', '138': '138'}
PARTY_MAP = {'1211063': '2211063', '55101541': '1211120'}  # owner-approved links
# discount -> 34 and expense account 525 -> 4123 are owner decisions (525 confirmed 2026-12-08).
DECIDED_MAP = {**BOX, **PARTY_MAP, '43': '34', '525': '4123'}
# Mappings awaiting the owner's confirmation: any line on these Ameen accounts is fatal, and the
# --account-map file may not map them either. Supplier 22105003 must not be linked to 2210606
# automatically.
PENDING_DECISION = {'22105003'}
SYP_BOX_AMEEN = {'131', '134', '135', '138'}
SALES = {'41', '42'}
COST = {'31', '1241'}
FORBIDDEN_OUT = SALES | COST
CASH_CUSTOMER = '1212005'
DISCOUNT_ACC = '34'
DEFAULT_CUTOFF = '2026-12-07'
LEGACY_VCH_REMARK = '\u0642\u064a\u062f \u0633\u0646\u062f\u0627\u062a \u0623\u0645\u064a\u0646'  # "qayd sanadat Ameen"
T_SALES = '\u0645\u0628\u064a\u0639\u0627\u062a'
T_RETURN = '\u0645\u0631\u062a\u062c\u0639'
T_PURCH = '\u0645\u0634\u062a\u0631\u064a\u0627\u062a'
TOL_LINE = 0.005
TOL_BILL = 0.015
MAX_ROUNDING = 0.05
EDARI_PROD_ROOT = os.path.normcase(os.path.abspath('C:\\Edari429'))


class Fatal(Exception):
    pass


def f(x):
    try:
        return float(x or 0)
    except (TypeError, ValueError):
        return 0.0


def is_syp_rate(rate):
    return rate is not None and 0 < f(rate) < 0.5


# ----------------------------------------------------------------------------- inputs

def load_json(path):
    with open(path, encoding='utf-8') as fh:
        return json.load(fh)


def load_bills(path):
    """Group bills.csv rows by bguid and run the internal total check."""
    groups = collections.OrderedDict()
    with open(path, encoding='utf-8-sig', newline='') as fh:
        for r in csv.DictReader(fh):
            groups.setdefault(r['bguid'], []).append(r)
    bills = []
    for g, rows in groups.items():
        h = rows[0]
        total = f(h['bill_total_usd'])
        bills.append({
            'bguid': g, 'day': (h['date'] or '')[:10], 'type': h['ameen_type'] or '',
            'no': int(f(h['ameen_no'])), 'rate': f(h['rate']) or 1.0,
            'party_acc': (h['party_acc'] or '').strip(), 'total_usd': total,
            'internal_ok': bill_internal_ok(rows, total, f(h['rate']) or 1.0),
        })
    return bills


def bill_internal_ok(rows, total, rate):
    h = rows[0]
    for mode in (0, 1):
        s = 0.0
        for r in rows:
            p = f(r['price'])
            if mode == 1:
                fac = f(r['f2']) if r['lunity'] == '2' else f(r['f3']) if r['lunity'] == '3' else 0
                if fac > 0:
                    p = p / fac
            s += f(r['qty']) * p - f(r['discount']) + f(r['extra'])
        for v in (s, s - f(h['TotalDisc']) + f(h['TotalExtra'])):
            if abs(v - total) <= TOL_BILL or abs(v * rate - total) <= TOL_BILL:
                return True
    return False


def bill_family(bty):
    return {1: 'sale', 3: 'return', 0: 'purchase'}.get(int(bty))


def type_family(t):
    if T_RETURN in t and T_SALES in t:
        return 'return'
    if T_SALES in t and T_RETURN not in t:
        return 'sale'
    if T_PURCH in t and T_RETURN not in t:
        return 'purchase'
    return 'other'


class Edari:
    """Read-only snapshot of Edari accounts (e_acc) and entry lines (e_win)."""

    def __init__(self, accs, lines):
        self.acur = {str(a['Num']): str(a.get('Acur') or '0') for a in accs}
        s2n = {a['Seq']: str(a['Num']) for a in accs}
        self.refs = {str(ln.get('Ref') or '') for ln in lines} - {''}
        self.remarks = [str(ln.get('Remarks') or '') for ln in lines]
        self.billnums = {int(ln['BillNum']) for ln in lines if ln.get('BillNum')}
        self.idx = collections.defaultdict(set)
        self.legacy_vch_days = set()
        for ln in lines:
            acc = s2n.get(ln['Acc'])
            usd = f(ln['Am']) * (f(ln['Equal']) if ln.get('Curr') else 1.0)
            self.idx[(str(ln['Date'])[:10], acc, bool(ln['Dept']), round(usd, 2))].add(ln['Num'])
            rm = str(ln.get('Remarks') or '')
            if LEGACY_VCH_REMARK in rm:
                self.legacy_vch_days.add(rm.split(LEGACY_VCH_REMARK, 1)[1].strip()[:10])

    def has_ref(self, ref):
        return ref in self.refs or any(ref in r for r in self.remarks)

    def entries_with(self, day, acc, dept, usd):
        return self.idx.get((day, acc, dept, round(abs(usd), 2)), set())


def merge_account_map(extra):
    """Built-in decided map + the owner-verified map file. The file may add accounts, never override
    a decided mapping, and never map an account that is pending an owner decision."""
    merged = dict(DECIDED_MAP)
    for k, v in extra.items():
        k, v = str(k).strip(), str(v).strip()
        if not k or not v:
            raise Fatal(f'account map: empty code in entry {k!r} -> {v!r}')
        if k in PENDING_DECISION:
            raise Fatal(f'account map: {k} awaits an owner decision and cannot be mapped')
        if k in DECIDED_MAP and DECIDED_MAP[k] != v:
            raise Fatal(f'account map: {k} -> {v} conflicts with decided mapping {k} -> {DECIDED_MAP[k]}')
        merged[k] = v
    return merged


def load_account_map(path):
    """JSON: {"verified_by": "...", "verified_at": "YYYY-MM-DD", "map": {"<ameen>": "<edari>", ...}}."""
    doc = load_json(path)
    if not isinstance(doc, dict) or not isinstance(doc.get('map'), dict):
        raise Fatal('account map: expected an object with a "map" object')
    if not str(doc.get('verified_by') or '').strip() or not str(doc.get('verified_at') or '').strip():
        raise Fatal('account map: verified_by and verified_at are required (owner-verified list only)')
    return doc['map']


# ----------------------------------------------------------------------------- core

class Generator:
    def __init__(self, edari, bills, account_map=None):
        self.e = edari
        self.box = dict(BOX)
        self.map = merge_account_map(account_map or {})
        self.bills = collections.defaultdict(list)
        for b in bills:
            self.bills[(b['day'], b['no'])].append(b)
        self.fatal = []
        self._unmapped_seen = set()

    def map_acc(self, ameen_acc, ctx):
        if ameen_acc in PENDING_DECISION:
            key = f'{ctx}:{ameen_acc}:pending'
            if key not in self._unmapped_seen:
                self._unmapped_seen.add(key)
                self.fatal.append(f'{ctx}: Ameen account {ameen_acc} mapping awaits owner decision')
        acc = self.map.get(ameen_acc)
        if acc is None:
            key = f'{ctx}:{ameen_acc}:unlisted'
            if key not in self._unmapped_seen:
                self._unmapped_seen.add(key)
                self.fatal.append(f'{ctx}: Ameen account {ameen_acc} is not in the approved account map')
            return f'UNMAPPED:{ameen_acc}'
        if acc not in self.e.acur and f'{ctx}:{ameen_acc}' not in self._unmapped_seen:
            self._unmapped_seen.add(f'{ctx}:{ameen_acc}')
            self.fatal.append(f'{ctx}: Ameen account {ameen_acc} -> {acc} not in Edari (unmapped)')
        if acc in FORBIDDEN_OUT:
            self.fatal.append(f'{ctx}: output on sales/cost account {acc} is not allowed')
        return acc

    def line(self, acc, usd, rate, ameen_acc, source):
        """Build one output line. usd is signed (+ debit). rate is USD per original unit."""
        syp = is_syp_rate(rate)
        if syp and self.e.acur.get(acc) == '2':
            am = round(abs(usd) / rate, 2)
            if abs(am - round(am)) < 0.011:
                am = float(round(am))
            return {'acc': acc, 'dept': usd > 0, 'am': am, 'curr': 2, 'equal': rate,
                    'usd': (am * rate) * (1 if usd > 0 else -1), 'ameen_acc': ameen_acc,
                    'syp_orig': round(abs(usd) / rate, 2), 'source': source}
        am = round(abs(usd), 2)
        return {'acc': acc, 'dept': usd > 0, 'am': am, 'curr': 0, 'equal': 1,
                'usd': am * (1 if usd > 0 else -1), 'ameen_acc': ameen_acc,
                'syp_orig': round(abs(usd) / rate, 2) if syp else '', 'source': source}

    def finalize(self, doc):
        lines = [ln for ln in doc['lines'] if ln['am'] != 0]
        res = -sum(ln['usd'] for ln in lines)
        doc['rounding'] = round(res, 4)
        if abs(res) > MAX_ROUNDING:
            self.fatal.append(f"{doc['ref']}: unbalanced by {res:.4f} USD (> {MAX_ROUNDING}); no plug is written")
        elif abs(res) >= TOL_LINE:
            lines.append(self.line(DISCOUNT_ACC, res, None, '', 'rounding'))
        net = sum(ln['usd'] for ln in lines)
        if abs(net) > TOL_LINE + 1e-9:
            self.fatal.append(f"{doc['ref']}: net {net:.4f} after rounding line")
        doc['lines'] = lines
        doc['net'] = round(net, 4)
        return doc

    # ---- vouchers (non-bill entries), aggregated per day per (account, currency, rate)
    def vouchers(self, day, vch):
        ref = f'AMN-VCH-{day}'
        doc = {'ref': ref, 'kind': 'voucher', 'day': day, 'lines': [], 'flags': [], 'box_ameen': collections.Counter()}
        if self.e.has_ref(ref):
            doc['flags'].append('ALREADY-IMPORTED:ref')
        if day in self.e.legacy_vch_days:
            doc['flags'].append('ALREADY-IMPORTED:legacy-voucher-entry')
        agg = collections.OrderedDict()
        src_net = 0.0
        for ln in vch:
            if str(ln['dt'])[:10] != day:
                continue
            a = str(ln['acc'])
            v = f(ln['dr']) - f(ln['cr'])
            src_net += v
            raw_rate = f(ln.get('rate'))
            cur = str(ln.get('cur') or '').strip()
            # A line in a non-USD currency must carry a usable rate; never default it to 1 (same rule as bills).
            if cur not in ('$', '') and not is_syp_rate(raw_rate):
                self.fatal.append(f'{ref}: SYP line on {a} without a usable rate')
            rate = raw_rate or 1.0
            acc = self.map_acc(a, ref)
            syp = is_syp_rate(rate) and self.e.acur.get(acc) == '2'
            k = (acc, 2 if syp else 0, round(rate, 12) if syp else 1.0)
            agg.setdefault(k, [0.0, 0.0, set()])
            agg[k][0] += v
            agg[k][1] += v / rate if is_syp_rate(rate) else 0.0
            agg[k][2].add(a)
            if a in self.box:
                doc['box_ameen'][a] += v
        if not agg:
            return None
        if abs(src_net) >= TOL_LINE:
            self.fatal.append(f'{ref}: Ameen vouchers for the day are unbalanced ({src_net:.4f})')
        for (acc, curr, rate), (v, syp, srcs) in agg.items():
            if abs(v) < TOL_LINE:
                continue
            doc['lines'].append(self.line(acc, v, rate if curr == 2 else (rate if syp else 1.0), '+'.join(sorted(srcs)), 'voucher'))
        return self.finalize(doc)

    # ---- cash received on bills (Ameen bill entries that touch a box)
    def match_bill(self, day, bnum, bty, gross):
        fam = bill_family(bty)
        cands = [b for b in self.bills.get((day, bnum), []) if type_family(b['type']) == fam]
        if len(cands) > 1:
            close = [b for b in cands if abs(b['total_usd'] - abs(gross)) <= TOL_BILL]
            cands = close or cands
        return cands

    def bill_cash(self, day, ce, ls):
        box = [ln for ln in ls if str(ln['acc']) in self.box]
        if not box:
            return None
        bnum, bty = int(ls[0]['bnum']), int(ls[0]['bty'])
        ref = f'AMN-CASH-{day}-{bty}-{bnum}'
        doc = {'ref': ref, 'kind': 'bill-cash', 'day': day, 'ce': ce, 'bnum': bnum, 'bty': bty,
               'lines': [], 'flags': [], 'box_ameen': collections.Counter()}
        for ln in box:
            doc['box_ameen'][str(ln['acc'])] += f(ln['dr']) - f(ln['cr'])
        if bty == 0:
            doc['status'] = 'SKIPPED-PURCHASE'
            doc['flags'].append('purchase: box line is carried by the imported purchase bill entry')
            return doc
        if self.e.has_ref(ref) or (100000 + bnum) in self.e.billnums:
            doc['flags'].append('ALREADY-IMPORTED:ref')
        gross = sum(f(ln['cr']) - f(ln['dr']) for ln in ls if str(ln['acc']) in SALES)
        disc = sum(f(ln['dr']) - f(ln['cr']) for ln in ls if str(ln['acc']) == '43')
        inv31 = sum(f(ln['dr']) - f(ln['cr']) for ln in ls if str(ln['acc']) == '31')
        inv1241 = sum(f(ln['dr']) - f(ln['cr']) for ln in ls if str(ln['acc']) == '1241')
        doc.update(gross=round(gross, 4), disc=round(disc, 4))
        # accounting / inventory reconciliation of the bill
        if not any(str(ln['acc']) in COST for ln in ls):
            doc['flags'].append('INV:no-cost-lines')
        elif abs(inv31 + inv1241) >= TOL_BILL:
            doc['flags'].append(f'INV:31+1241={inv31 + inv1241:.4f}')
        elif (bty == 1 and inv1241 > 0) or (bty == 3 and inv1241 < 0):
            doc['flags'].append('INV:1241-direction')
        cands = self.match_bill(day, bnum, bty, gross)
        party_lines = [ln for ln in ls if str(ln['acc']) not in self.box and str(ln['acc']) not in SALES | COST | {'43'}]
        if len(cands) == 1:
            b = cands[0]
            doc['bguid'] = b['bguid']
            if not b['internal_ok']:
                doc['flags'].append('BILL:internal-total-mismatch')
            if abs(abs(gross) - b['total_usd']) > TOL_BILL and abs(abs(gross) - disc * (1 if bty == 1 else -1) - b['total_usd']) > TOL_BILL:
                doc['flags'].append(f"BILL:gross {abs(gross):.2f} != bill {b['total_usd']:.2f}")
            pa = b['party_acc']
        elif not cands and not party_lines:
            doc['flags'].append('BILL:not-in-bills-snapshot (no party line -> cash customer)')
            pa = ''
        else:
            self.fatal.append(f'{ref}: bill not resolved uniquely ({len(cands)} candidates)')
            return None
        boxsum = sum(f(ln['dr']) - f(ln['cr']) for ln in box)
        if abs(abs(gross) - abs(boxsum + disc)) >= TOL_BILL:
            doc['flags'].append('PARTIAL')
        rates = {round(f(ln.get('rate')) or 1.0, 12) for ln in box}
        for ln in box:
            a = str(ln['acc'])
            rate = f(ln.get('rate')) or 1.0
            if str(ln.get('cur') or '') not in ('$', '') and not is_syp_rate(rate):
                self.fatal.append(f'{ref}: SYP box line on {a} without a usable rate')
            doc['lines'].append(self.line(self.map_acc(a, ref), f(ln['dr']) - f(ln['cr']), rate, a, 'bill-box'))
        if abs(disc) >= TOL_LINE:
            doc['lines'].append(self.line(self.map_acc('43', ref), disc, None, '43', 'bill-discount'))
        prate = rates.pop() if len(rates) == 1 else 1.0
        # A named party goes through the approved map; no party means the Edari cash customer (an Edari code).
        party = self.map_acc(pa, ref) if pa else CASH_CUSTOMER
        if not pa and CASH_CUSTOMER not in self.e.acur:
            self.fatal.append(f'{ref}: Edari cash customer {CASH_CUSTOMER} not in the Edari account snapshot')
        doc['lines'].append(self.line(party, -(boxsum + disc), prate, pa or '(cash)', 'bill-party'))
        # duplicate payment check (FirstPay already entered as its own Edari entry)
        box_hits = [self.e.entries_with(day, ln['acc'], ln['dept'], ln['usd']) for ln in doc['lines'] if ln['source'] == 'bill-box']
        pl = doc['lines'][-1]
        party_hits = self.e.entries_with(day, pl['acc'], pl['dept'], pl['usd'])
        common = set.intersection(*box_hits, party_hits) if box_hits else set()
        if common:
            doc['flags'].append('FIRSTPAY-DUP:' + ','.join(str(n) for n in sorted(common)))
        elif box_hits and all(box_hits):
            doc['flags'].append('POSSIBLE-DUP:box-amount-seen')
        return self.finalize(doc)

    def run(self, days, cash, vch):
        docs = []
        for day in days:
            d = self.vouchers(day, vch)
            if d:
                docs.append(d)
            ents = collections.OrderedDict()
            for ln in sorted((ln for ln in cash if str(ln['dt'])[:10] == day), key=lambda ln: (ln['ce'])):
                ents.setdefault(ln['ce'], []).append(ln)
            for ce, ls in ents.items():
                d = self.bill_cash(day, ce, ls)
                if d:
                    docs.append(d)
        seen = collections.Counter(d['ref'] for d in docs)
        for r, n in seen.items():
            if n > 1:
                self.fatal.append(f'{r}: duplicate Ref within this run ({n} documents)')
        for d in docs:
            if any(x.startswith(('ALREADY-IMPORTED', 'FIRSTPAY-DUP')) for x in d['flags']):
                d.setdefault('status', 'ALREADY-IMPORTED')
            elif any(x.startswith('POSSIBLE-DUP') for x in d['flags']):
                # box side already present in Edari on the same day: never emit, a human decides
                d.setdefault('status', 'HOLD-REVIEW')
            else:
                d.setdefault('status', 'NEW')
        return docs


# ----------------------------------------------------------------------------- outputs

# equal = USD per one unit of the line currency (as stored in Edari e_win.Equal), written as a fixed decimal;
# syp_per_usd is the same rate the other way round (e.g. 14000) for operator cross-checking only.
IMPORT_COLS = ['mode', 'day', 'ref', 'line', 'edari_acc', 'side', 'am', 'curr', 'equal', 'syp_per_usd', 'usd_debit', 'usd_credit',
               'syp_original', 'ameen_acc', 'source']
AUDIT_COLS = ['mode', 'day', 'ref', 'kind', 'status', 'ameen_ce', 'bnum', 'bty', 'lines', 'usd_debit', 'usd_credit',
              'net', 'rounding', 'gross', 'discount', 'flags']


def safe_out_dir(path, allow_root=False):
    p = os.path.normcase(os.path.abspath(path))
    # The raw-path check keeps the guard effective whatever the host OS treats as a path separator.
    raw = str(path).replace('\\', '/').lower().rstrip('/')
    if (p == EDARI_PROD_ROOT or p.startswith(EDARI_PROD_ROOT + os.sep)
            or raw == 'c:/edari429' or raw.startswith('c:/edari429/')):
        raise Fatal(f'refusing to write under {EDARI_PROD_ROOT}')
    if allow_root:
        return p
    ok_root = os.path.normcase('C:\\OZK-MIG\\readiness-20261205')
    if not (p == ok_root or p.startswith(ok_root + os.sep) or os.sep + 'sandbox-' in p or os.path.basename(p).startswith('sandbox-')):
        raise Fatal(f'output must be under {ok_root} or a sandbox-* folder: {path}')
    return p


def fixed_rate(x):
    """Fixed-point text for a rate (never scientific notation such as 7.1e-05)."""
    return format(f(x), '.12f').rstrip('0').rstrip('.') or '0'


def syp_per_usd(ln):
    return round(1 / f(ln['equal']), 4) if ln['curr'] == 2 and f(ln['equal']) > 0 else ''


def doc_rows(mode, docs, emit_statuses):
    rows = []
    for d in docs:
        if d['status'] not in emit_statuses:
            continue
        for i, ln in enumerate(d['lines'], 1):
            rows.append([mode, d['day'], d['ref'], i, ln['acc'], 'Dr' if ln['dept'] else 'Cr', ln['am'], ln['curr'],
                         fixed_rate(ln['equal']), syp_per_usd(ln), round(max(ln['usd'], 0), 2), round(max(-ln['usd'], 0), 2), ln['syp_orig'],
                         ln['ameen_acc'], ln['source']])
    return rows


def audit_rows(mode, docs):
    rows = []
    for d in docs:
        dr = sum(ln['usd'] for ln in d['lines'] if ln['usd'] > 0)
        cr = -sum(ln['usd'] for ln in d['lines'] if ln['usd'] < 0)
        rows.append([mode, d['day'], d['ref'], d['kind'], d['status'], d.get('ce', ''), d.get('bnum', ''), d.get('bty', ''),
                     len(d['lines']), round(dr, 2), round(cr, 2), d.get('net', ''), d.get('rounding', ''),
                     d.get('gross', ''), d.get('disc', ''), ' | '.join(d['flags'])])
    return rows


def write_csv(path, cols, rows):
    with open(path, 'w', newline='', encoding='utf-8-sig') as fh:
        w = csv.writer(fh)
        w.writerow(cols)
        w.writerows(rows)


def write_xlsx(path, imp, aud):
    try:
        import openpyxl
    except ImportError:
        return False
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'import'
    ws.append(['\u0633\u0637\u0631', '\u0627\u0644\u062d\u0633\u0627\u0628', '\u0627\u0633\u0645 \u0627\u0644\u062d\u0633\u0627\u0628 (\u0627\u0644\u0625\u062f\u0627\u0631\u064a)',
               '\u0645\u062f\u064a\u0646', '\u062f\u0627\u0626\u0646', '\u0631\u0645\u0632 \u0627\u0644\u0623\u0645\u064a\u0646',
               'currency', 'foreign_amount', 'rate', 'ref', 'day', 'source'])
    ix = {c: i for i, c in enumerate(IMPORT_COLS)}  # by name, so adding a column cannot shift the sheet
    for r in imp:
        v = {name: r[i] for name, i in ix.items()}
        ws.append([v['line'], v['edari_acc'], '', v['usd_debit'], v['usd_credit'], v['ameen_acc'], v['curr'],
                   v['am'] if v['curr'] == 2 else '', v['equal'], v['ref'], v['day'], v['source']])
    wa = wb.create_sheet('audit')
    wa.append(AUDIT_COLS)
    for r in aud:
        wa.append(r)
    wb.save(path)
    return True


def box_truth_compare(docs, truth, days, box_keys):
    """Per day per Ameen box: Ameen box movement (all entries) vs generator (bill-cash + purchases + vouchers)."""
    t = collections.defaultdict(float)
    for ln in truth:
        d = str(ln['dt'])[:10]
        if d in days and str(ln['acc']) in box_keys:
            part = 'bill' if ln.get('ptype') == 2 else 'voucher'
            t[(d, str(ln['acc']), part)] += f(ln['dr']) - f(ln['cr'])
    g = collections.defaultdict(float)
    for d in docs:
        part = 'voucher' if d['kind'] == 'voucher' else 'bill'
        for a, v in d['box_ameen'].items():
            g[(d['day'], a, part)] += v
    out = []
    for k in sorted(set(t) | set(g)):
        out.append({'day': k[0], 'ameen_box': k[1], 'part': k[2], 'ameen': round(t.get(k, 0), 2),
                    'generator': round(g.get(k, 0), 2), 'diff': round(t.get(k, 0) - g.get(k, 0), 2)})
    return out


def invalidate_previous_outputs(base):
    """Rename import files left by an earlier run of the same period so a failed re-run can never
    leave an older, valid-looking import file next to the new audit."""
    import datetime as dt
    stamp = dt.datetime.now().strftime('%Y%m%dT%H%M%S')
    for path in (base + '_import.csv', base + '_import_NOT-FOR-IMPORT.csv', base + '.xlsx', base + '_ERRORS.txt'):
        if os.path.exists(path):
            os.replace(path, f'{path}.stale-{stamp}')


def day_range(a, b):
    import datetime as dt
    x, y = dt.date.fromisoformat(a), dt.date.fromisoformat(b)
    out = []
    while x <= y:
        out.append(x.isoformat())
        x += dt.timedelta(days=1)
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--from', dest='dfrom', required=True)
    ap.add_argument('--to', dest='dto', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--cash', required=True, help='a_cash.json (Ameen bill-entry lines touching cash)')
    ap.add_argument('--vouch', required=True, help='a_vchrec.json (Ameen non-bill voucher lines)')
    ap.add_argument('--bills', required=True, help='bills.csv (Ameen bill lines)')
    ap.add_argument('--edari-win', required=True, help='e_win.json snapshot (read-only)')
    ap.add_argument('--edari-acc', required=True, help='e_acc.json snapshot (read-only)')
    ap.add_argument('--box-truth', help='a_boxall.json for the regression comparison')
    ap.add_argument('--account-map', required=True,
                    help='owner-verified JSON map of every other Ameen account -> Edari account (kept off the repo)')
    ap.add_argument('--cutoff', default=DEFAULT_CUTOFF)
    ap.add_argument('--validate', action='store_true', help='regression mode: days <= cutoff allowed, VALIDATION-ONLY output')
    ap.add_argument('--allow-root', action='store_true', help='tests only: allow any output folder except C:\\Edari429')
    a = ap.parse_args(argv)
    try:
        out = safe_out_dir(a.out, a.allow_root)
        days = day_range(a.dfrom, a.dto)
        old = [d for d in days if d <= a.cutoff]
        if old and not a.validate:
            raise Fatal(f'days {old[0]}..{old[-1]} are <= cutoff {a.cutoff}; use --validate for a dry comparison')
        mode = 'VALIDATION-ONLY' if a.validate else 'IMPORT-PREVIEW'
        edari = Edari(load_json(a.edari_acc), load_json(a.edari_win))
        gen = Generator(edari, load_bills(a.bills), load_account_map(a.account_map))
        docs = gen.run(days, load_json(a.cash), load_json(a.vouch))
    except Fatal as e:
        print('FATAL:', e, file=sys.stderr)
        return 2
    os.makedirs(out, exist_ok=True)
    base = os.path.join(out, f'{mode}_{a.dfrom}_{a.dto}')
    invalidate_previous_outputs(base)
    emit = {'NEW', 'ALREADY-IMPORTED', 'HOLD-REVIEW'} if a.validate else {'NEW'}
    imp, aud = doc_rows(mode, docs, emit), audit_rows(mode, docs)
    summary = {'mode': mode, 'from': a.dfrom, 'to': a.dto, 'box_map_133': BOX['133'],
               'documents': collections.Counter(d['status'] for d in docs), 'import_lines': len(imp),
               'fatal': gen.fatal}
    if gen.fatal:
        with open(base + '_ERRORS.txt', 'w', encoding='utf-8') as fh:
            fh.write('\n'.join(gen.fatal) + '\n')
        print(f'FATAL: {len(gen.fatal)} error(s). See {base}_ERRORS.txt', file=sys.stderr)
        if not a.validate:
            write_csv(base + '_audit.csv', AUDIT_COLS, aud)
            print(json.dumps(summary, ensure_ascii=False, indent=1))
            print('no import file written', file=sys.stderr)
            return 3
        # validation mode keeps writing the comparison files so the errors can be reviewed in context
    write_csv(base + ('_import_NOT-FOR-IMPORT.csv' if gen.fatal else '_import.csv'), IMPORT_COLS, imp)
    write_csv(base + '_audit.csv', AUDIT_COLS, aud)
    summary['xlsx'] = write_xlsx(base + '.xlsx', imp, aud)
    if a.box_truth:
        cmp_ = box_truth_compare(docs, load_json(a.box_truth), set(days), set(gen.box))
        summary['box_truth'] = cmp_
    by_acc = collections.defaultdict(float)
    for d in docs:
        if d['status'] in emit:
            for ln in d['lines']:
                by_acc[ln['acc']] += ln['usd']
    summary['net_by_edari_acc'] = {k: round(v, 2) for k, v in sorted(by_acc.items())}
    with open(base + '_summary.json', 'w', encoding='utf-8') as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in summary.items() if k != 'box_truth'}, ensure_ascii=False, indent=1))
    return 3 if gen.fatal else 0


if __name__ == '__main__':
    sys.exit(main())
