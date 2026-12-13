"""Offline Android chat acceptance checks. Run: python -I -S -B android/tests/test_chat_recovery.py"""
from copy import deepcopy
from hashlib import sha256
import json
import re
import unittest


class EvidenceError(ValueError):
    """A fixed diagnostic code, never a transcript, locator, or identifier."""


def _need(ok, code):
    if not ok:
        raise EvidenceError(code)


def _sha(text): return sha256(text.encode('utf-8')).hexdigest()
def _digest(rows): return _sha(json.dumps([(r, _sha(str(rid)), _sha(t)) for r, rid, t in rows], separators=(',', ':')) + '\n')


def _dialog(rows, stage):
    _need(isinstance(rows, list), stage + '-full-transcript-required')
    result, seen = [], set()
    for row in rows:
        _need(isinstance(row, dict), stage + '-invalid-row')
        msg = row.get('message')
        if row.get('role') == 'user':
            role, text = 'user', row.get('content')
        elif row.get('kind') == 'send-message' and isinstance(msg, dict) and msg.get('type') == 'text':
            role, text = 'assistant', msg.get('content')
        else:
            continue
        rid = row.get('id')
        _need(type(rid) is int or isinstance(rid, str) and rid.strip(), stage + '-missing-row-id')
        _need(str(rid) not in seen, stage + '-duplicate-row-id')
        _need(isinstance(text, str), stage + '-invalid-text')
        seen.add(str(rid))
        result.append((role, rid, text))
    return result


def _check_bubbles(snapshot, records, stage):
    _need(isinstance(snapshot, list), stage + '-bubble-read-required')
    _need(len(snapshot) == len(records), stage + '-bubble-count')
    for b, (role, _, text) in zip(snapshot, records):
        _need(isinstance(b, dict) and b.get('role') == role and isinstance(b.get('text'), str)
              and b['text'].strip() == text.strip(), stage + '-bubble-order-or-content')


def _check_readback(ev):
    _need(isinstance(ev, dict), 'reconnect-observations-required')
    for field, reason in (('deviceTags', 'unbound-paired-device'), ('agentTags', 'unbound-agent')):
        tags = ev.get(field)
        _need(isinstance(tags, (list, tuple)) and len(tags) == 4 and isinstance(tags[0], str)
              and re.fullmatch(r'[0-9a-f]{64}', tags[0]) and all(t == tags[0] for t in tags), reason)
    fields = ('secondHistorySeq', 'transportDownSeq', 'transportUpSeq',
              'freshHistoryRequestSeq', 'freshHistoryReplySeq', 'freshUiSeq')
    seq = [ev.get(f) for f in fields]
    _need(all(type(n) is int and n >= 0 for n in seq) and all(a < b for a, b in zip(seq, seq[1:])),
          'missing-or-out-of-order-reconnect-read')
    counts = ev.get('submitCounts')
    _need(isinstance(counts, (list, tuple)) and tuple(counts) == (1, 1, 0) and all(type(n) is int for n in counts),
          'unexpected-native-submit-count')
    return {'samePairedDevice': True, 'sameAgent': True, 'submitCounts': list(counts), **dict(zip(fields, seq))}


def verify_chat_recovery(prompts, label, *, baseline, first, second, recovered, bubbles, evidence):
    """Verify complete chronological getAgentTranscript arrays for one clean text-only chat."""
    _need(isinstance(prompts, (tuple, list)) and len(prompts) == 2 and all(isinstance(p, str) and p.strip() for p in prompts)
          and prompts[0] != prompts[1] and isinstance(label, str) and label and label.strip() == label
          and label not in prompts[1], 'invalid-context-challenge')
    _need(isinstance(bubbles, dict), 'native-bubble-reads-required')
    readback = _check_readback(evidence)
    previous = _dialog(baseline, 'baseline')
    _need(not any(label in text or text in prompts for _, _, text in previous), 'challenge-in-baseline')
    prior_raw, turns = baseline, []
    for stage, raw, prompt in (('first', first, prompts[0]), ('second', second, prompts[1])):
        current = _dialog(raw, stage)
        _need(current[:len(previous)] == previous, stage + '-prior-records-changed')
        added = current[len(previous):]
        _need(len(added) == 2, stage + '-new-text-row-count')
        (ur, uid, ut), (ar, aid, at) = added
        _need(ur == 'user' and ut == prompt and ar == 'assistant' and at.strip() == label, stage + '-turn-order-or-content')
        prior_ids = {str(r['id']) for r in prior_raw if r.get('id') is not None}
        _need(not {str(uid), str(aid)} & prior_ids, stage + '-reused-prior-id')
        _check_bubbles(bubbles.get(stage), current, stage)
        turns.append({'userRowTag': _sha(str(uid)), 'promptSha256': _sha(ut),
                      'replyRowTag': _sha(str(aid)), 'replySha256': _sha(at)})
        previous, prior_raw = current, raw
    restored = _dialog(recovered, 'recovered')
    _need(restored == previous, 'recovered-records-changed')
    _check_bubbles(bubbles.get('recovered'), restored, 'recovered')
    return {'turns': turns, 'readback': readback, 'beforeReconnectDialogSha256': _digest(previous),
            'afterReconnectDialogSha256': _digest(restored), 'newTextRowsOnReconnect': len(restored) - len(previous),
            'uiTextRowCounts': {s: len(bubbles[s]) for s in ('first', 'second', 'recovered')}}


class ChatRecoveryTests(unittest.TestCase):
    def setUp(self):
        label, p1, p2 = 'PB-7ab41c', 'Join PB-, 7ab and 41c.', 'Recall the previous label. Ref R-02.'
        u = lambda rid, txt: {'role': 'user', 'id': rid, 'content': txt}
        a = lambda rid: {'kind': 'send-message', 'id': rid, 'message': {'type': 'text', 'content': label}}
        base = [u('old-user', 'Earlier.')]
        first = [*base, u('u1', p1), {'id': 'trace-one', 'role': 'assistant', 'content': label}, a('r1')]
        second = [*first, u('u2', p2), a('r2')]
        ui1 = [{'role': 'user', 'text': 'Earlier.'}, {'role': 'user', 'text': p1}, {'role': 'assistant', 'text': label}]
        ui2 = [*ui1, {'role': 'user', 'text': p2}, {'role': 'assistant', 'text': label}]
        self.args = dict(prompts=(p1, p2), label=label, baseline=deepcopy(base), first=deepcopy(first),
                         second=deepcopy(second), recovered=deepcopy(second),
                         bubbles={'first': deepcopy(ui1), 'second': deepcopy(ui2), 'recovered': deepcopy(ui2)},
                         evidence={'deviceTags': [_sha('dev')] * 4, 'agentTags': [_sha('agt')] * 4, 'submitCounts': [1, 1, 0],
                                   'secondHistorySeq': 5, 'transportDownSeq': 8, 'transportUpSeq': 9,
                                   'freshHistoryRequestSeq': 12, 'freshHistoryReplySeq': 13, 'freshUiSeq': 16})

    def test_valid_recovery_and_all_rejection_invariants(self):
        self.args['recovered'] = [r for r in self.args['recovered'] if r.get('id') != 'trace-one']
        rep = verify_chat_recovery(**self.args)
        self.assertEqual((rep['beforeReconnectDialogSha256'], rep['newTextRowsOnReconnect'], rep['uiTextRowCounts']),
                         (rep['afterReconnectDialogSha256'], 0, {'first': 3, 'second': 5, 'recovered': 5}))
        self.assertFalse(any(raw in json.dumps(rep) for raw in (*self.args['prompts'], self.args['label'], 'old-user', 'r1')))
        sec, rec, ui, proof = self.args['second'], self.args['recovered'], self.args['bubbles'], self.args['evidence']
        for code, kw in (
            ('first-duplicate-row-id', {'first': [*self.args['first'], self.args['first'][-1]]}),
            ('second-new-text-row-count', {'second': [*sec, {**sec[-1], 'id': 'copy'}]}),
            ('second-turn-order-or-content', {'second': [*sec[:-2], sec[-1], sec[-2]]}),
            ('second-reused-prior-id', {'second': [*sec[:-1], {**sec[-1], 'id': 'trace-one'}]}),
            ('second-missing-row-id', {'second': [*sec[:-1], {**sec[-1], 'id': None}]}),
            ('second-prior-records-changed', {'second': [*sec[:3], {**sec[3], 'id': 'replaced'}, *sec[4:]]}),
            ('recovered-records-changed', {'recovered': rec[:-1]}),
            ('recovered-records-changed', {'recovered': [*rec[:-2], rec[-1], rec[-2]]}),
            ('recovered-records-changed', {'recovered': [*rec[:-1], {**rec[-1], 'message': {'type': 'text', 'content': self.args['label'] + ' '}}]}),
            ('challenge-in-baseline', {'baseline': [{'role': 'user', 'id': 'old', 'content': self.args['label']}]}),
            ('invalid-context-challenge', {'prompts': (self.args['prompts'][0], 'Echo ' + self.args['label'])}),
            ('recovered-full-transcript-required', {'recovered': {'entries': rec}}),
            ('reconnect-observations-required', {'evidence': None}),
            ('recovered-bubble-read-required', {'bubbles': {**ui, 'recovered': None}}),
            ('recovered-bubble-count', {'bubbles': {**ui, 'recovered': ui['recovered'][:-1]}}),
            ('second-bubble-order-or-content', {'bubbles': {**ui, 'second': [*ui['second'][:-2], ui['second'][-1], ui['second'][-2]]}}),
            ('missing-or-out-of-order-reconnect-read', {'evidence': {**proof, 'transportUpSeq': proof['transportDownSeq']}}),
            ('unbound-paired-device', {'evidence': {**proof, 'deviceTags': [*proof['deviceTags'][:-1], _sha('other')]}}),
            ('unbound-agent', {'evidence': {**proof, 'agentTags': [*proof['agentTags'][:-1], _sha('other')]}}),
            ('unexpected-native-submit-count', {'evidence': {**proof, 'submitCounts': [1, 1, 1]}}),
        ):
            with self.assertRaises(EvidenceError) as exc:
                verify_chat_recovery(**{**self.args, **kw})
            self.assertEqual(str(exc.exception), code)


if __name__ == '__main__':
    unittest.main()
