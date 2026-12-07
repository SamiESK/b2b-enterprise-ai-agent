import hashlib
import os
import sys
import urllib.request

SOURCE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/f1890d9f152c896d250a77557a5751a93d494776/'


def main(listing, dest):
    os.makedirs(dest, exist_ok=True)
    with open(listing) as f:
        wanted = [line.split() for line in f if line.strip()]
    for digest, path in wanted:
        with urllib.request.urlopen(SOURCE + path, timeout=120) as r:
            data = r.read()
        got = hashlib.sha256(data).hexdigest()
        if got != digest:
            sys.exit(f'{path}: sha256 is {got}, expected {digest}')
        with open(os.path.join(dest, os.path.basename(path)), 'wb') as f:
            f.write(data)
    print(f'{len(wanted)} map files checked and saved in {dest}')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
