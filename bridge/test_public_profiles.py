"""Enrollment is isolated per mailbox even on the same Exchange endpoint."""
import secrets
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import profiles
from storage import Store
from transports import EasTransport


class PublicProfiles(unittest.TestCase):
    def test_https_only_without_embedded_credentials(self):
        self.assertEqual(profiles.endpoint("mail.example.org/owa/", "ews"),
                         "https://mail.example.org/EWS/Exchange.asmx")
        self.assertEqual(profiles.endpoint("https://mail.example.org:443", "eas"),
                         "https://mail.example.org:443/Microsoft-Server-ActiveSync")
        for host in ("", "http://mail.example.org", "https://user@mail.example.org",
                     "mail.example.org/path", "mail.example.org?token=abc", "file:///local"):
            with self.subTest(host=host), self.assertRaises(ValueError):
                profiles.endpoint(host, "ews")
        for key in ("../account", "x" * 32, "ab" * 15, "a" * 32 + ".dpapi"):
            with self.assertRaises(ValueError):
                profiles.profile_path(key)

    def test_same_transport_separate_secrets_and_folder_trees(self):
        def discovery(config):
            return {"key": config["email"], "folders": {"inbox": config["username"]}}

        with tempfile.TemporaryDirectory() as tmp, patch.object(profiles, "ROOT", Path(tmp)), \
                patch.object(profiles, "probe", side_effect=discovery):
            results = []
            for login in ("one", "two"):
                password = secrets.token_hex(20)
                email = login + "@example.test"
                data = profiles.configure(dict(email=email, username=login, protocol="eas",
                                               server="mail.example.org", password=password))
                key = data["key"]
                results.append(data)
                ciphertext = profiles.profile_path(key).read_bytes()
                self.assertNotIn(password.encode(), ciphertext)
                self.assertNotIn(data["token"].encode(), ciphertext)
                self.assertEqual(profiles.credential(key)["password"], password)
            self.assertNotEqual(results[0]["key"], results[1]["key"])
            self.assertNotEqual(results[0]["token"], results[1]["token"])
            for own, other in (results, results[::-1]):
                key = own["key"]
                cfg = profiles.credential(key)
                store = Store(Path(tmp) / (key + ".sqlite3"))
                try:
                    client = EasTransport(key, cfg["deviceId"], store).client
                    self.assertEqual(client.username, cfg["username"])
                    self.assertEqual(client.hierarchy_key, cfg["email"])
                    self.assertEqual(client.folder_cache, {"inbox": cfg["username"]})
                    self.assertIsNone(store.get_meta(other["key"] + ".hierarchy"))
                finally:
                    store.db.close()

    def test_ews_uses_only_configured_service(self):
        with patch("exchangelib.Account") as account:
            profiles.probe(dict(protocol="ews", email="one@example.test", username="one",
                                password=secrets.token_hex(20),
                                endpoint=profiles.endpoint("mail.example.org", "ews")))
            args = account.call_args.kwargs
            self.assertFalse(args["autodiscover"])
            self.assertEqual(args["config"].service_endpoint, "https://mail.example.org/EWS/Exchange.asmx")
