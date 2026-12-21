import unittest
from unittest.mock import patch
from egress import Policy


class RelayPolicyTest(unittest.TestCase):
    def setUp(self):
        self.rules = dict(mode="allowlist", allow_hosts=["example.com"],
                          allow_patterns=["*.example.org"], allow_private=[], deny_cidrs=["8.8.8.0/24"])

    @patch("socket.getaddrinfo")
    def test_only_resolve_allowed_hosts(self, resolve):
        policy = Policy(self.rules)
        for host in ["example.com.evil", "example.org", "notexample.org", "127.0.0.1", "bad..example.org"]:
            with self.assertRaises(ValueError):
                policy.address(host)
        resolve.assert_not_called()
        resolve.return_value = [((ip, 443),) for ip in ["127.0.0.1", "8.8.8.8", "1.1.1.1"]]
        self.assertEqual(policy.address("api.example.org"), ("1.1.1.1", 443))
        resolve.assert_called_once()

    @patch("socket.getaddrinfo")
    def test_public_excludes_internal_and_denied_addresses(self, resolve):
        policy = Policy(dict(self.rules, mode="public", allow_hosts=[], allow_patterns=[]))
        for ip in ["10.0.0.1", "169.254.169.254", "100.100.100.100", "224.0.0.1", "8.8.8.8"]:
            resolve.return_value = [((ip, 443),)]
            with self.assertRaises(ValueError):
                policy.address("example.com")

    def test_unsupported_rules_fail_closed(self):
        for extra in [dict(mode="invalid"), dict(allow_private=["10.0.0.0/8"]),
                      dict(allow_patterns=["*"]), dict(deny_cidrs=["bad"]), dict(unknown=True)]:
            with self.assertRaises(ValueError):
                Policy(dict(self.rules, **extra))
