import contextlib
import importlib.util
import os
from pathlib import Path
import socketserver
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('certificate', Path(__file__).parents[1] / 'check-certificate.py')
certificate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(certificate)


class CertificateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        root = Path(cls.temporary.name)
        cls.cert = root / 'certificate.pem'
        key = root / 'key.pem'
        subprocess.run([
            'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
            '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
            '-keyout', str(key), '-out', str(cls.cert),
        ], check=True, capture_output=True)
        server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_context.load_cert_chain(cls.cert, key)

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                try:
                    with server_context.wrap_socket(self.request, server_side=True):
                        pass
                except ssl.SSLError:
                    pass

        cls.server = socketserver.ThreadingTCPServer(('127.0.0.1', 0), Handler)
        cls.server.daemon_threads = True
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.temporary.cleanup()

    @contextlib.contextmanager
    def trust_test_certificate(self):
        with patch.dict(os.environ, {'SSL_CERT_FILE': str(self.cert), 'SSL_CERT_DIR': self.temporary.name}):
            yield

    def test_trusted_certificate_and_public_identity_can_be_checked_locally(self):
        with self.trust_test_certificate():
            expires, hours = certificate.check_certificate('localhost', '127.0.0.1', self.port, 24)
        self.assertTrue(expires)
        self.assertGreater(hours, 47)

    def test_insufficient_remaining_lifetime_fails_before_expiry(self):
        with self.trust_test_certificate(), self.assertRaisesRegex(ValueError, 'expires in'):
            certificate.check_certificate('localhost', '127.0.0.1', self.port, 72)

    def test_certificate_identity_validation_is_required(self):
        with self.trust_test_certificate(), self.assertRaises(ssl.SSLCertVerificationError):
            certificate.check_certificate('192.0.2.1', '127.0.0.1', self.port)

    def test_untrusted_certificate_is_rejected(self):
        with patch.dict(os.environ, {'SSL_CERT_FILE': str(self.cert) + '.absent', 'SSL_CERT_DIR': self.temporary.name}), \
                self.assertRaises(ssl.SSLCertVerificationError):
            certificate.check_certificate('localhost', '127.0.0.1', self.port)


if __name__ == '__main__':
    unittest.main()
