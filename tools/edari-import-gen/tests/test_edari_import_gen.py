"""Unit tests for edari_import_gen (synthetic data only, no real customer data).

Run:  python -m unittest discover -s tools/edari-import-gen/tests -v
"""
import csv
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import edari_import_gen as g  # noqa: E402

DAY = '2026-12-10'
SYP = 1 / 14000.0

ACCS = [  # synthetic chart: Num, Acur ('2' = SYP account)
    ('134', '2'), ('132', '0'), ('135', '2'), ('136', '0'), ('137', '0'), ('138', '2'), ('4113', '2'),
    ('34', '0'), ('4123', '0'), ('1212005', '2'), ('12120001', '0'), ('4107', '0'),
]
BILL_COLS = ['bguid', 'date', 'ameen_type', 'ameen_no', 'rate', 'party_acc', 'bill_total_usd', 'price', 'f2', 'f3',
             'lunity', 'qty', 'discount', 'extra', 'TotalDisc', 'TotalExtra']


def e_acc():
    return [{'Seq': i + 1, 'Num': n, 'Acur': c} for i, (n, c) in enumerate(ACCS)]


def seq(num):
    return next(i + 1 for i, (n, _) in enumerate(ACCS) if n == num)


def e_line(num, dept, am, curr=0, equal=1, day=DAY, entry=9001, ref='', remarks='', billnum=None):
    return {'Num': entry, 'Date': day + 'T00:00:00', 'Acc': seq(num), 'Dept': dept, 'Am': am, 'Curr': curr,
            'Equal': equal, 'Ref': ref, 'Remarks': remarks, 'BillNum': billnum}


def bill(no=500, total=10.0, party='', day=DAY):
    return {'bguid': f'g{no}', 'day': day, 'type': g.T_SALES, 'no': no, 'rate': 1.0, 'party_acc': party,
            'total_usd': total, 'internal_ok': True}


def cash_bill_lines(no=500, box='134', box_usd=9.5, rate=SYP, disc=0.5, gross=10.0, ce='ce1', bty=1, day=DAY):
    return [
        {'dt': day, 'ce': ce, 'acc': '41', 'dr': 0, 'cr': gross, 'rate': 1, 'cur': '$', 'bnum': no, 'bty': bty},
        {'dt': day, 'ce': ce, 'acc': '43', 'dr': disc, 'cr': 0, 'rate': 1, 'cur': '$', 'bnum': no, 'bty': bty},
        {'dt': day, 'ce': ce, 'acc': box, 'dr': box_usd, 'cr': 0, 'rate': rate, 'cur': 'SP', 'bnum': no, 'bty': bty},
        {'dt': day, 'ce': ce, 'acc': '31', 'dr': 0, 'cr': 7.0, 'rate': 1, 'cur': '$', 'bnum': no, 'bty': bty},
        {'dt': day, 'ce': ce, 'acc': '1241', 'dr': 7.0, 'cr': 0, 'rate': 1, 'cur': '$', 'bnum': no, 'bty': bty},
    ]


TEST_MAP = {'502': '4107', '12120001': '12120001'}  # synthetic owner-verified map


def run(cash=(), vch=(), win=(), bills=(), account_map=None):
    gen = g.Generator(g.Edari(e_acc(), list(win)), list(bills), TEST_MAP if account_map is None else account_map)
    return gen, gen.run([DAY], list(cash), list(vch))


def by_source(doc, source):
    return [ln for ln in doc['lines'] if ln['source'] == source]


class BoxMappingTests(unittest.TestCase):
    def vch(self, ameen_box, other='502'):
        return [{'dt': DAY, 'acc': ameen_box, 'dr': 5, 'cr': 0, 'rate': 1},
                {'dt': DAY, 'acc': other, 'dr': 0, 'cr': 5, 'rate': 1}]

    def test_default_box_map(self):
        for ameen, edari in (('131', '135'), ('132', '132'), ('133', '136'), ('134', '134'), ('135', '4113'),
                             ('137', '137'), ('138', '138')):
            gen, docs = run(vch=self.vch(ameen))
            self.assertEqual(gen.fatal, [], ameen)
            accs = {ln['acc'] for ln in docs[0]['lines']}
            self.assertEqual(accs, {edari, '4107'}, ameen)

    def test_box_133_is_136_only(self):
        self.assertEqual(g.BOX['133'], '136')
        gen, docs = run(vch=self.vch('133'))
        self.assertEqual({ln['acc'] for ln in docs[0]['lines']}, {'136', '4107'})


class CurrencyTests(unittest.TestCase):
    def test_syp_line_keeps_original_amount_and_rate(self):
        gen, docs = run(cash=cash_bill_lines(), bills=[bill()])
        self.assertEqual(gen.fatal, [])
        box = by_source(docs[0], 'bill-box')[0]
        self.assertEqual((box['acc'], box['curr'], box['am'], box['equal']), ('134', 2, 133000.0, SYP))
        self.assertAlmostEqual(box['usd'], 9.5, places=6)

    def test_syp_rate_on_usd_account_stays_usd(self):
        gen, docs = run(cash=cash_bill_lines(box='132'), bills=[bill()])
        box = by_source(docs[0], 'bill-box')[0]
        self.assertEqual((box['acc'], box['curr'], box['am'], box['equal']), ('132', 0, 9.5, 1))
        self.assertEqual(box['syp_orig'], 133000.0)

    def test_syp_voucher_line_without_rate_is_fatal(self):
        for rate in (0, None, 1):
            vch = [{'dt': DAY, 'acc': '134', 'dr': 5, 'cr': 0, 'rate': rate, 'cur': 'SP'},
                   {'dt': DAY, 'acc': '502', 'dr': 0, 'cr': 5, 'rate': 1, 'cur': '$'}]
            gen, _ = run(vch=vch)
            self.assertTrue(any('134' in m and 'usable rate' in m for m in gen.fatal), (rate, gen.fatal))

    def test_syp_box_line_without_rate_is_fatal(self):
        gen, _ = run(cash=cash_bill_lines(rate=0), bills=[bill()])
        self.assertTrue(any('without a usable rate' in x for x in gen.fatal))


class CashBillTests(unittest.TestCase):
    def test_cash_bill_box_discount_party(self):
        gen, docs = run(cash=cash_bill_lines(), bills=[bill()])
        d = docs[0]
        self.assertEqual(d['status'], 'NEW')
        self.assertEqual(d['ref'], f'AMN-CASH-{DAY}-1-500')
        disc = by_source(d, 'bill-discount')[0]
        self.assertEqual((disc['acc'], disc['dept'], disc['am']), ('34', True, 0.5))
        party = by_source(d, 'bill-party')[0]
        # 1212005 is a SYP account in Edari: the SYP payment stays in SYP at the bill's rate, USD value unchanged.
        self.assertEqual((party['acc'], party['dept'], party['am'], party['curr']), (g.CASH_CUSTOMER, False, 140000.0, 2))
        self.assertAlmostEqual(party['usd'], -10.0, places=6)
        self.assertLessEqual(abs(d['net']), g.TOL_LINE)
        self.assertFalse(any(ln['acc'] in g.FORBIDDEN_OUT for ln in d['lines']))

    def test_party_from_bill_snapshot(self):
        gen, docs = run(cash=cash_bill_lines(), bills=[bill(party='12120001')])
        self.assertEqual(by_source(docs[0], 'bill-party')[0]['acc'], '12120001')

    def test_inventory_mismatch_flagged(self):
        ls = cash_bill_lines()
        ls[4]['dr'] = 6.0
        _, docs = run(cash=ls, bills=[bill()])
        self.assertTrue(any(x.startswith('INV:31+1241') for x in docs[0]['flags']))

    def test_purchase_skipped(self):
        _, docs = run(cash=cash_bill_lines(bty=0), bills=[])
        self.assertEqual(docs[0]['status'], 'SKIPPED-PURCHASE')
        self.assertEqual(docs[0]['lines'], [])


class DuplicateTests(unittest.TestCase):
    def test_firstpay_duplicate_is_already_imported(self):
        win = [e_line('134', True, 133000, curr=2, equal=SYP), e_line(g.CASH_CUSTOMER, False, 10.0)]
        _, docs = run(cash=cash_bill_lines(), bills=[bill()], win=win)
        self.assertEqual(docs[0]['status'], 'ALREADY-IMPORTED')
        self.assertIn('FIRSTPAY-DUP:9001', docs[0]['flags'])

    def test_box_side_only_is_hold_review(self):
        win = [e_line('134', True, 133000, curr=2, equal=SYP), e_line(g.CASH_CUSTOMER, False, 9.99)]
        _, docs = run(cash=cash_bill_lines(), bills=[bill()], win=win)
        self.assertEqual(docs[0]['status'], 'HOLD-REVIEW')

    def test_ref_already_in_edari(self):
        win = [e_line('132', True, 1, ref=f'AMN-CASH-{DAY}-1-500')]
        _, docs = run(cash=cash_bill_lines(), bills=[bill()], win=win)
        self.assertEqual(docs[0]['status'], 'ALREADY-IMPORTED')

    def test_billnum_already_in_edari(self):
        win = [e_line('132', True, 1, billnum=100500)]
        _, docs = run(cash=cash_bill_lines(), bills=[bill()], win=win)
        self.assertEqual(docs[0]['status'], 'ALREADY-IMPORTED')

    def test_legacy_voucher_day(self):
        win = [e_line('132', True, 1, remarks=g.LEGACY_VCH_REMARK + ' ' + DAY)]
        vch = [{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1}, {'dt': DAY, 'acc': '502', 'dr': 0, 'cr': 5, 'rate': 1}]
        _, docs = run(vch=vch, win=win)
        self.assertEqual(docs[0]['status'], 'ALREADY-IMPORTED')

    def test_duplicate_ref_within_run_is_fatal(self):
        ls = cash_bill_lines() + cash_bill_lines(ce='ce2')
        gen, _ = run(cash=ls, bills=[bill()])
        self.assertTrue(any('duplicate Ref' in x for x in gen.fatal))


class FatalTests(unittest.TestCase):
    def test_unmapped_account_is_fatal(self):
        vch = [{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1}, {'dt': DAY, 'acc': '99999999', 'dr': 0, 'cr': 5, 'rate': 1}]
        gen, _ = run(vch=vch)
        self.assertTrue(any('99999999' in x and 'not in the approved account map' in x for x in gen.fatal), gen.fatal)

    def test_no_same_code_fallback(self):
        # 4107 exists in Edari, but Ameen 4107 is not in the approved map: must stop, not post to Edari 4107.
        vch = [{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1}, {'dt': DAY, 'acc': '4107', 'dr': 0, 'cr': 5, 'rate': 1}]
        gen, _ = run(vch=vch)
        self.assertTrue(any('4107' in x and 'not in the approved account map' in x for x in gen.fatal), gen.fatal)

    def test_cash_customer_must_exist_in_edari(self):
        saved = list(ACCS)
        try:
            ACCS[:] = [x for x in ACCS if x[0] != g.CASH_CUSTOMER]
            gen, _ = run(cash=cash_bill_lines(), bills=[bill()])
        finally:
            ACCS[:] = saved
        self.assertTrue(any(g.CASH_CUSTOMER in m and 'snapshot' in m for m in gen.fatal), gen.fatal)

    def test_unlisted_party_is_fatal(self):
        gen, _ = run(cash=cash_bill_lines(), bills=[bill(party='12120001')], account_map={})
        self.assertTrue(any('12120001' in x for x in gen.fatal), gen.fatal)

    def test_supplier_22105003_is_pending(self):
        gen, _ = run(vch=[{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1},
                          {'dt': DAY, 'acc': '22105003', 'dr': 0, 'cr': 5, 'rate': 1}])
        self.assertTrue(any('22105003' in m and 'awaits owner decision' in m for m in gen.fatal), gen.fatal)

    def test_map_file_cannot_map_pending_or_override_decided(self):
        for bad in ({'525': '4124'}, {'22105003': '2210606'}, {'133': '132'}, {'43': '35'}):
            with self.assertRaises(g.Fatal, msg=str(bad)):
                g.merge_account_map(bad)

    def test_decided_mapping_525_to_4123(self):
        gen, docs = run(vch=[{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1},
                             {'dt': DAY, 'acc': '525', 'dr': 0, 'cr': 5, 'rate': 1}])
        self.assertEqual(gen.fatal, [])
        self.assertEqual({ln['acc'] for ln in docs[0]['lines']}, {'132', '4123'})

    def test_unbalanced_vouchers_are_fatal(self):
        vch = [{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1}, {'dt': DAY, 'acc': '502', 'dr': 0, 'cr': 4, 'rate': 1}]
        gen, _ = run(vch=vch)
        self.assertTrue(any('unbalanced' in x for x in gen.fatal))


class CliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='edari-gen-test-')
        p = lambda n: os.path.join(self.tmp, n)  # noqa: E731
        with open(p('acc.json'), 'w', encoding='utf-8') as fh:
            json.dump(e_acc(), fh)
        with open(p('win.json'), 'w', encoding='utf-8') as fh:
            json.dump([e_line('134', True, 133000, curr=2, equal=SYP, entry=1), e_line(g.CASH_CUSTOMER, False, 10.0, entry=1)], fh)
        cash = cash_bill_lines() + cash_bill_lines(no=501, ce='ce2', box='132')
        with open(p('cash.json'), 'w', encoding='utf-8') as fh:
            json.dump(cash, fh)
        with open(p('vch.json'), 'w', encoding='utf-8') as fh:
            json.dump([], fh)
        with open(p('bills.csv'), 'w', encoding='utf-8', newline='') as fh:
            w = csv.DictWriter(fh, BILL_COLS)
            w.writeheader()
            for no in (500, 501):
                w.writerow({'bguid': f'g{no}', 'date': DAY, 'ameen_type': g.T_SALES, 'ameen_no': no, 'rate': 1,
                            'party_acc': '', 'bill_total_usd': 10, 'price': 10, 'f2': 0, 'f3': 0, 'lunity': '1',
                            'qty': 1, 'discount': 0, 'extra': 0, 'TotalDisc': 0, 'TotalExtra': 0})
        with open(p('map.json'), 'w', encoding='utf-8') as fh:
            json.dump({'verified_by': 'test', 'verified_at': '2026-12-08', 'map': TEST_MAP}, fh)
        self.map_path = p('map.json')
        self.base = ['--account-map', p('map.json'), '--cash', p('cash.json'), '--vouch', p('vch.json'), '--bills', p('bills.csv'),
                     '--edari-win', p('win.json'), '--edari-acc', p('acc.json')]
        self.out = p('out')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_refuses_days_up_to_cutoff_without_validate(self):
        rc = g.main(['--from', '2026-12-07', '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 2)
        self.assertFalse(os.path.exists(self.out))

    def test_refuses_edari_production_folder(self):
        rc = g.main(['--from', DAY, '--to', DAY, '--out', 'C:\\Edari429\\x', '--allow-root'] + self.base)
        self.assertEqual(rc, 2)

    def test_box_map_option_removed(self):
        with self.assertRaises(SystemExit):
            g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root', '--box-map-133', '132'] + self.base)

    def test_unverified_map_file_refused(self):
        with open(self.map_path, 'w', encoding='utf-8') as fh:
            json.dump({'map': TEST_MAP}, fh)
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 2)
        self.assertFalse(os.path.exists(self.out))

    def test_unlisted_account_writes_no_import_file(self):
        with open(self.map_path, 'w', encoding='utf-8') as fh:
            json.dump({'verified_by': 'test', 'verified_at': '2026-12-08', 'map': {}}, fh)
        vch = [{'dt': DAY, 'ce': 'v1', 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1},
               {'dt': DAY, 'ce': 'v1', 'acc': '502', 'dr': 0, 'cr': 5, 'rate': 1}]
        with open(os.path.join(self.tmp, 'vch.json'), 'w', encoding='utf-8') as fh:
            json.dump(vch, fh)
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 3)
        self.assertFalse(os.path.exists(os.path.join(self.out, f'IMPORT-PREVIEW_{DAY}_{DAY}_import.csv')))

    def test_failed_rerun_invalidates_previous_import_file(self):
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 0)
        imp = os.path.join(self.out, f'IMPORT-PREVIEW_{DAY}_{DAY}_import.csv')
        self.assertTrue(os.path.exists(imp))
        with open(self.map_path, 'w', encoding='utf-8') as fh:
            json.dump({'verified_by': 'test', 'verified_at': '2026-12-08', 'map': {}}, fh)
        with open(os.path.join(self.tmp, 'vch.json'), 'w', encoding='utf-8') as fh:
            json.dump([{'dt': DAY, 'acc': '132', 'dr': 5, 'cr': 0, 'rate': 1},
                       {'dt': DAY, 'acc': '502', 'dr': 0, 'cr': 5, 'rate': 1}], fh)
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 3)
        self.assertFalse(os.path.exists(imp))
        self.assertTrue(any(n.startswith(os.path.basename(imp) + '.stale-') for n in os.listdir(self.out)))

    def test_rate_columns_fixed_decimal(self):
        self.assertEqual(g.fixed_rate(1 / 14000.0), '0.000071428571')
        self.assertEqual(g.fixed_rate(1), '1')
        self.assertEqual(g.syp_per_usd({'curr': 2, 'equal': 1 / 14000.0}), 14000.0)
        self.assertEqual(g.syp_per_usd({'curr': 0, 'equal': 1}), '')
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 0)
        with open(os.path.join(self.out, f'IMPORT-PREVIEW_{DAY}_{DAY}_import.csv'), encoding='utf-8-sig') as fh:
            text = fh.read()
        self.assertNotIn('e-0', text)

    def test_xlsx_import_sheet_matches_csv_by_column_name(self):
        try:
            import openpyxl
        except ImportError:
            self.skipTest('openpyxl not installed')
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 0)
        base = os.path.join(self.out, f'IMPORT-PREVIEW_{DAY}_{DAY}')
        with open(base + '_import.csv', encoding='utf-8-sig') as fh:
            rows = list(csv.DictReader(fh))
        ws = openpyxl.load_workbook(base + '.xlsx')['import']
        sheet = list(ws.iter_rows(min_row=2, values_only=True))
        self.assertEqual(len(sheet), len(rows))
        self.assertTrue(any(r['curr'] == '2' for r in rows))  # covers a SYP line
        def num(v):
            return 0.0 if v in ('', None) else float(v)
        for r, x in zip(rows, sheet):
            self.assertEqual(str(x[1]), r['edari_acc'])
            self.assertAlmostEqual(num(x[3]), num(r['usd_debit']), places=6)
            self.assertAlmostEqual(num(x[4]), num(r['usd_credit']), places=6)
            self.assertEqual(str(x[5] or ''), r['ameen_acc'])
            self.assertEqual(str(x[6]), r['curr'])
            if r['curr'] == '2':
                self.assertAlmostEqual(num(x[7]), num(r['am']), places=6)
            self.assertEqual(str(x[8]), r['equal'])
            self.assertEqual((x[9], x[10], x[11]), (r['ref'], r['day'], r['source']))

    def test_import_mode_emits_new_only(self):
        rc = g.main(['--from', DAY, '--to', DAY, '--out', self.out, '--allow-root'] + self.base)
        self.assertEqual(rc, 0)
        with open(os.path.join(self.out, f'IMPORT-PREVIEW_{DAY}_{DAY}_import.csv'), encoding='utf-8-sig') as fh:
            refs = {r['ref'] for r in csv.DictReader(fh)}
        self.assertEqual(refs, {f'AMN-CASH-{DAY}-1-501'})  # 500 is FIRSTPAY-DUP of entry 1


class HygieneTests(unittest.TestCase):
    """The package must never carry secrets or real-data files."""
    PATTERNS = ('password=', 'pwd=', 'data source=', 'server=', 'user id=', 'apikey', 'service_role', 'begin private key')

    def test_no_secrets_or_data_files(self):
        root = os.path.dirname(HERE)
        for dirpath, _dirs, files in os.walk(root):
            if '__pycache__' in dirpath:
                continue
            for name in files:
                path = os.path.join(dirpath, name)
                self.assertFalse(name.lower().endswith(('.csv', '.xlsx', '.env')) or name.lower().startswith('account-map'),
                                 f'data/secret file in package: {path}')
                with open(path, encoding='utf-8', errors='ignore') as fh:
                    text = fh.read().lower()
                for pat in self.PATTERNS:
                    if pat in text and not (path == os.path.abspath(__file__)):
                        self.fail(f'{pat!r} found in {path}')


if __name__ == '__main__':
    unittest.main()
