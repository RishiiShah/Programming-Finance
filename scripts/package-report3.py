"""Package only Report #3 code, Jasmine tests, two datasets and run instructions."""
from pathlib import Path, PurePosixPath
from zipfile import ZipFile, ZIP_DEFLATED
from datetime import datetime, timedelta
import csv
import hashlib
import json
import math

root = Path(__file__).resolve().parents[1]
payload = {
    'README.md': (root / 'docs/submission-readme.md').read_bytes(),
    'package-lock.json': (root / 'package-lock.json').read_bytes(),
}
package = json.loads((root / 'package.json').read_text())
package['scripts'].pop('submit', None)  # Packaging belongs to the repository, not the submitted runtime.
payload['package.json'] = (json.dumps(package, indent=2) + '\n').encode()
for directory, suffixes in {'src': {'.js'}, 'public': {'.js', '.css', '.html', '.txt'}, 'spec': {'.js', '.json'}}.items():
    for file in (root / directory).rglob('*'):
        if file.is_file() and file.suffix in suffixes:
            relative = file.relative_to(root)
            assert not file.is_symlink() and not any(part.startswith('.') for part in relative.parts), relative
            payload[relative.as_posix()] = file.read_bytes()
for name in ('seed.js', 'reset.js', 'refresh.js', 'import-data.js', 'capture-live.js', 'export-data.js'):
    payload['scripts/' + name] = (root / 'scripts' / name).read_bytes()

columns = {
    'historical': ['ticker','date','open','high','low','close','volume','source'],
    'realtime': ['ticker','captured_at','as_of','price','prev_close','day_high','day_low','volume','currency','session_start','session_end','source','source_url'],
}
counts = {}
for name in columns:
    file = root / 'data' / (name + '.csv')
    count, tickers, keys = 0, set(), set()
    with file.open(newline='') as stream:
        rows = csv.DictReader(stream)
        assert rows.fieldnames == columns[name], name + ': unexpected columns'
        for row in rows:
            assert None not in row and all(value is not None for value in row.values()), row
            assert row['source'] == ('yahoo' if name == 'historical' else 'yahoo-live'), row
            price = float(row['close' if name == 'historical' else 'price'])
            assert math.isfinite(price) and price > 0, row
            key = (row['ticker'], row['date' if name == 'historical' else 'captured_at'])
            assert key not in keys, key
            keys.add(key)
            if name == 'realtime':
                captured, as_of = (datetime.fromisoformat(row[c].replace('Z', '+00:00')) for c in ('captured_at', 'as_of'))
                assert captured.tzinfo and as_of.tzinfo and as_of <= captured + timedelta(minutes=1), row
                assert row['currency'] == 'USD' and row['source_url'].startswith(('https://query1.finance.yahoo.com/v8/finance/chart/', 'https://query2.finance.yahoo.com/v8/finance/chart/')), row
            tickers.add(row['ticker'])
            count += 1
    assert count and len(tickers) == 43, (name, count, len(tickers))
    counts[name] = {'rows': count, 'tickers': len(tickers)}
    payload['data/' + file.name] = file.read_bytes()

output = root / 'output'
output.mkdir(exist_ok=True)
archive = output / 'Report_3_Shah_Patel_Bhopi.zip'
with ZipFile(archive, 'w', ZIP_DEFLATED, compresslevel=9) as bundle:
    for name, content in sorted(payload.items()):
        bundle.writestr('Report_3/' + name, content)
with ZipFile(archive) as bundle:
    assert bundle.testzip() is None
    assert set(bundle.namelist()) == {'Report_3/' + name for name in payload}
    for name in bundle.namelist():
        parts = PurePosixPath(name).parts
        assert not any(part.startswith('.') or part in ('node_modules','tmp','__pycache__') for part in parts), name
        assert not name.endswith(('.db','.sqlite','.pdf','.zip','.log','.py')), name
        assert bundle.read(name) == payload['/'.join(parts[1:])], name
    assert sum(name.endswith('.csv') for name in bundle.namelist()) == 2
print(f'{archive}\n{len(payload)} required files; {archive.stat().st_size:,} bytes\n{json.dumps(counts)}')
print('SHA-256: ' + hashlib.sha256(archive.read_bytes()).hexdigest())
