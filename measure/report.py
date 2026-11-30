#!/usr/bin/env python3
"""Verify the stored run signatures and regenerate docs/device-caps.md."""
import argparse
import hmac
import json
from pathlib import Path
import re

GROUPS = ('desktop', 'phone', 'PROXY')


def verify(path, root):
    match = re.fullmatch(r'(desktop|phone|PROXY)-(0|1|4|8)-([0-9a-f]{32})-([0-9a-f]{64})\.json', path.name)
    if not match:
        raise ValueError('Invalid result filename')
    scope, cap, run, signature = match.groups()
    key = hmac.digest(root, run.encode('ascii'), 'sha256')
    body = path.read_bytes()
    if not hmac.compare_digest(hmac.digest(key, body, 'sha256').hex(), signature):
        raise ValueError(f'Invalid signature for {run}')
    record = json.loads(body)
    details = json.loads(record['details'])
    if record['device'] != details['device'] or scope not in ('PROXY', record['device']):
        raise ValueError(f'Device class disagrees with samples for {run}')
    if details.get('workload') != 'boat-receiver-32':
        raise ValueError(f'Wrong receiver workload for {run}')
    rows = details['rows']
    counts = [0, 1, 4, 8]
    target = {'desktop': 16.7, 'phone': 33.3}[details['device']]
    if [(r['count'], r['view']) for r in rows] != [(n, v) for n in counts for v in ('stationary', 'sail-by')]:
        raise ValueError(f'Incomplete run {run}')
    if not all(len({t['ship'] for t in r['tracks']}) == len({t['ssrc'] for t in r['tracks']}) == r['count'] and r['samples'] >= 2 and
               all(t['frames'] > 0 for t in r['tracks']) and 0 < r['p50'] <= r['p95'] for r in rows):
        raise ValueError(f'Invalid samples for {run}')
    measured = max([0] + [n for n in counts if all(r['p95'] <= target for r in rows if r['count'] <= n)])
    if (scope, int(cap), measured, target) != (record['scope'], record['cap'], record['cap'], details['target']):
        raise ValueError(f'Cap disagrees with samples for {run}')
    return scope, measured, run, details, record['captain']


def generate(records):
    lines = ['# Device sail caps', '',
             'The provisional limit is eight remote sails. A measured class uses the lowest cap recorded by a configured reference captain for that class. Software GL runs are listed separately.', '',
             '| Device class | Frame p95 target | Remote sail cap |', '| --- | ---: | ---: |']
    for scope in GROUPS:
        caps = [cap for group, cap, _, _, _ in records if scope == group]
        target = {'desktop': '16.7 ms', 'phone': '33.3 ms', 'PROXY': 'by device class'}[scope]
        lines.append(f'| {scope} | {target} | {min(caps) if caps else "UNMEASURED"} |')
    if records:
        lines += ['', 'Each row shows the worse p95 across the stationary view and sail-by, in milliseconds.', '',
                  '| Run | Class | 0 sails | 1 sail | 4 sails | 8 sails |',
                  '| --- | --- | ---: | ---: | ---: | ---: |']
        for scope, _, run, details, captain in records:
            values = [max(r['p95'] for r in details['rows'] if r['count'] == n) for n in (0, 1, 4, 8)]
            lines.append('| ' + ' | '.join([run, scope, *(f'{v:.2f}' for v in values)]) + ' |')
    lines += ['', 'The receiver renders 32 hulls and decodes up to eight distinct VP8 tracks from configured Boat sources. The eight-track mix is two near, four mid and two far.', '']
    return '\n'.join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('private', type=Path, help='private harbour directory containing measure.key and receiver-results/')
    parser.add_argument('--output', type=Path, default=Path('docs/device-caps.md'))
    args = parser.parse_args()
    key = (args.private / 'measure.key').read_bytes()
    results = args.private / 'receiver-results'
    if not results.is_dir() or len(key) != 32:
        parser.error('Invalid measurement directory')
    records = [verify(p, key) for p in sorted(results.glob('*.json'))]
    references = json.loads((args.private / 'measure-references.json').read_text())
    args.output.write_text(generate([r for r in records if r[4] in references]))


if __name__ == '__main__':
    main()
