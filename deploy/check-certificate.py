#!/usr/bin/env python3
"""Verify the served certificate chain, identity, and remaining lifetime."""

import argparse
import math
import socket
import ssl
import sys
import time


def check_certificate(address, connect_host=None, port=443, min_valid_hours=24):
    context = ssl.create_default_context()
    with socket.create_connection((connect_host or address, port), timeout=10) as raw:
        with context.wrap_socket(raw, server_hostname=address) as connection:
            certificate = connection.getpeercert()
    expires_at = ssl.cert_time_to_seconds(certificate['notAfter'])
    hours_left = (expires_at - time.time()) / 3600
    if hours_left < min_valid_hours:
        raise ValueError(f'Certificate expires in {hours_left:.1f} hours; require {min_valid_hours:g}')
    return certificate['notAfter'], hours_left


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('address', help='certificate IP address or hostname to verify')
    parser.add_argument('--connect-host', help='connect locally while verifying the public certificate identity')
    parser.add_argument('--port', type=int, default=443)
    parser.add_argument('--min-valid-hours', type=float, default=24)
    args = parser.parse_args()
    if not math.isfinite(args.min_valid_hours) or args.min_valid_hours < 0:
        parser.error('--min-valid-hours must be a nonnegative finite number')
    try:
        expires, hours_left = check_certificate(args.address, args.connect_host, args.port, args.min_valid_hours)
    except (OSError, ValueError) as error:
        print(f'Certificate check failed for {args.address}: {error}', file=sys.stderr)
        return 1
    print(f'Certificate verified for {args.address}; expires {expires} ({hours_left:.1f} hours left)')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
