import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import urllib.error
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('quota_usage', Path(__file__).with_name('usage.py'))
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)


class UsageTests(unittest.TestCase):
    def payload(self, **quota):
        return {'login': 'account', 'quota_snapshots': {'premium_interactions': {
            'entitlement': 1000, 'remaining': 900, 'unlimited': False, **quota}}}

    def test_uses_credits_before_rounded_or_outdated_remaining(self):
        row = usage.normalize(self.payload(credits_used=116.021, remaining=884, percent_remaining=88.4), 'copilot', 'account')
        self.assertEqual(row['used'], 116.021)
        self.assertEqual(row['percent'], 11.6021)
        self.assertEqual(usage.normalize(self.payload(quota_remaining=883.75), 'migration')['used'], 116.25)

    def test_zero_unlimited_and_overage_do_not_mislead(self):
        zero = usage.normalize(self.payload(entitlement=0, credits_used=0), 'copilot')
        self.assertIsNone(zero['percent'])
        unlimited = usage.normalize(self.payload(unlimited=True, credits_used=14), 'migration')
        self.assertIsNone(unlimited['percent'])
        self.assertTrue(unlimited['unlimited'])
        overage = usage.normalize(self.payload(credits_used=1200), 'copilot')
        self.assertEqual(overage['percent'], 120)
        self.assertIn('120.00%', usage.render({'accounts': [overage]}))

    def test_missing_or_invalid_data_is_not_a_fake_zero(self):
        for data in ({'login': 'account'}, self.payload(entitlement=float('inf')), self.payload(credits_used=-1)):
            with self.assertRaises(ValueError):
                usage.normalize(data, 'copilot')
        with self.assertRaises(ValueError):
            usage.normalize(self.payload(), 'copilot', 'another-account')

    def test_tokens_are_selected_for_current_account_without_changing_config(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.json'
            config = {'lastLoggedInUser': {'host': 'https://github.com', 'login': 'account'},
                      'authTokens': {'https://github.com:account': {'token': 'legacy-secret'},
                                     'https://github.com:account:github': {'token': 'github-secret'}}}
            path.write_text(json.dumps(config))
            before = path.read_bytes()
            token, login = usage.credentials('copilot', Path(directory)/'unused', path)
            self.assertEqual((token, login), ('github-secret', 'account'))
            self.assertEqual(before, path.read_bytes())
            config['lastLoggedInUser']['host'] = 'https://untrusted.invalid'
            path.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                usage.credentials('copilot', Path(directory)/'unused', path)

    def test_both_accounts_read_independent_json_configs(self):
        with tempfile.TemporaryDirectory() as directory:
            paths = [Path(directory) / 'first.json', Path(directory) / 'second.json']
            for path, login in zip(paths, ['first', 'second']):
                path.write_text(json.dumps({'lastLoggedInUser': {'host': 'https://github.com', 'login': login},
                    'authTokens': {f'https://github.com:{login}:github': {'token': f'{login}-private-token'}}}))
            before = [path.read_bytes() for path in paths]
            self.assertEqual(usage.credentials('migration', *paths), ('first-private-token', 'first'))
            self.assertEqual(usage.credentials('copilot', *paths), ('second-private-token', 'second'))
            self.assertEqual(before, [path.read_bytes() for path in paths])
            with self.assertRaises(ValueError):
                usage.normalize(self.payload(), 'migration', 'first')

    def test_cli_comment_headers_preserve_credentials_urls_and_config(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.json'
            config = {'lastLoggedInUser': {'host': 'https://github.com', 'login': 'account'},
                      'authTokens': {'https://github.com:account:github': {'token': 'private-test-token'}},
                      'trustedFolders': ['https://example.invalid/path//folder']}
            for prefix in ('', '\ufeff'):
                with self.subTest(bom=bool(prefix)):
                    path.write_text(prefix + '// User settings belong in settings.json.\n'
                                    '  // This file is managed automatically.\n' + json.dumps(config, indent=2),
                                    encoding='utf-8')
                    before = path.read_bytes()
                    for account_id in ('migration', 'copilot'):
                        self.assertEqual(usage.credentials(account_id, path, path), ('private-test-token', 'account'))
                    self.assertEqual(before, path.read_bytes())

    def test_failure_preserves_last_good_usage_without_secrets_or_body(self):
        with tempfile.TemporaryDirectory() as directory:
            token = Path(directory) / 'config.json'
            token.write_text(json.dumps({'lastLoggedInUser': {'host': 'https://github.com', 'login': 'account'}, 'authTokens': {'https://github.com:account:github': {'token': 'sensitive-test-value'}}}))
            old = {'used': 15, 'quota': 100, 'percent': 15, 'login': 'account', 'updatedAt': '2026-10-17T00:00:00Z', 'token': 'old-secret'}
            def fail(_token):
                raise urllib.error.HTTPError(usage.ENDPOINT, 401, 'sensitive-test-value', {}, None)
            row = usage.collect_one('migration', old, token, Path(directory)/'unused', fail)
            self.assertEqual(row['used'], 15)
            self.assertEqual(row['updatedAt'], old['updatedAt'])
            self.assertEqual(row['status'], 'error')
            self.assertNotIn('secret', json.dumps(row))
            self.assertNotIn('sensitive-test-value', json.dumps(row))
            self.assertEqual(row['error'], '认证失效或无权限，请重新授权')

    def test_transient_network_failures_retry_but_auth_errors_do_not(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(self.payload()).encode()
        opener = MagicMock()
        opener.open.side_effect = [urllib.error.URLError('reset'), TimeoutError(), response]
        with patch.object(usage.urllib.request, 'build_opener', return_value=opener), patch.object(usage.time, 'sleep') as sleep:
            result = usage.github_usage('private-test-token')
        self.assertEqual(result['login'], 'account')
        self.assertEqual(opener.open.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
        opener.open.reset_mock()
        opener.open.side_effect = urllib.error.HTTPError(usage.ENDPOINT, 401, 'Unauthorized', {}, None)
        with patch.object(usage.urllib.request, 'build_opener', return_value=opener), patch.object(usage.time, 'sleep') as sleep:
            with self.assertRaises(urllib.error.HTTPError):
                usage.github_usage('private-test-token')
        self.assertEqual(opener.open.call_count, 1)
        sleep.assert_not_called()

    def test_atomic_private_cache_and_ansi_band_without_bar_characters(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'private/usage.json'
            usage.atomic_write(path, {'accounts': []})
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(usage.read_cache(path)['accounts'], [])
        band = usage.color_line(50, 20)
        self.assertIn('\033[48;2;', band)
        self.assertNotIn('█', band)
        self.assertNotIn('#', band)

    def test_quota_always_ignores_proxy_environment(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(self.payload()).encode()
        opener = MagicMock()
        opener.open.return_value = response
        with patch.dict(usage.os.environ, {'HTTPS_PROXY': 'http://127.0.0.1:1', 'https_proxy': 'http://127.0.0.1:1'}, clear=True), \
                patch.object(usage.urllib.request, 'build_opener', return_value=opener) as build:
            self.assertEqual(usage.github_usage('private-test-token')['login'], 'account')
        self.assertEqual(build.call_count, 1)
        self.assertEqual(build.call_args.args[0].proxies, {})
        self.assertIsInstance(build.call_args.args[1], usage.NoRedirects)
        self.assertIsNone(build.call_args.args[1].redirect_request(None, None, 302, '', {}, 'https://other.invalid'))
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, 'https://api.github.com/copilot_internal/user')
        self.assertEqual(request.host, 'api.github.com')
        self.assertEqual(request.get_header('Authorization'), 'token private-test-token')

    def test_auth_rate_limit_and_redirect_errors_do_not_switch_routes(self):
        for code in (401, 403, 429, 302):
            with self.subTest(code=code):
                opener = MagicMock()
                opener.open.side_effect = urllib.error.HTTPError(usage.ENDPOINT, code, 'error', {}, None)
                with patch.object(usage.urllib.request, 'getproxies', return_value={'https': 'http://127.0.0.1:17890'}), \
                        patch.object(usage.urllib.request, 'build_opener', return_value=opener) as build, \
                        patch.object(usage.time, 'sleep') as sleep:
                    with self.assertRaises(urllib.error.HTTPError):
                        usage.github_usage('private-test-token')
                self.assertEqual(build.call_count, 1)
                self.assertEqual(opener.open.call_count, 1)
                sleep.assert_not_called()

    def test_server_errors_retry_existing_route(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(self.payload()).encode()
        opener = MagicMock()
        opener.open.side_effect = [urllib.error.HTTPError(usage.ENDPOINT, 503, 'unavailable', {}, None), response]
        with patch.object(usage.urllib.request, 'getproxies', return_value={'https': 'http://127.0.0.1:17890'}), \
                patch.object(usage.urllib.request, 'build_opener', return_value=opener) as build, \
                patch.object(usage.time, 'sleep'):
            self.assertEqual(usage.github_usage('private-test-token')['login'], 'account')
        self.assertEqual(build.call_count, 1)
        self.assertEqual(opener.open.call_count, 2)


if __name__ == '__main__':
    unittest.main()
