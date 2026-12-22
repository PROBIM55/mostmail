import unittest
from unittest.mock import Mock
from eas import ActiveSync, ProtocolError, n
from mail_content import descriptors
from wbxml import decode, encode


def response(*children):
    root = n(20, 5, n(20, 14, n(20, 6, n(20, 13, text="1"), n(20, 11, *children))))
    return decode(encode(root))


class LazyTests(unittest.TestCase):
    def test_text_request_with_attachments_never_asks_for_mime_or_file(self):
        reader = ActiveSync.__new__(ActiveSync)
        reader.command = Mock(return_value=response(
            n(17, 10, n(17, 6, text="2"), n(17, 11, text="<p>Hello</p>")),
            n(17, 14, n(17, 15, n(17, 16, text="a.zip"), n(17, 17, text="reference")))))
        text, html, files = reader.body("folder", "remote")
        self.assertEqual((text, html, len(files)), ("<p>Hello</p>", True, 1))
        self.assertEqual(reader.command.call_count, 1)
        fetch = reader.command.call_args.args[1].child(20, 6)
        self.assertIsNone(fetch.child(17, 17))
        self.assertEqual(fetch.child(20, 8).text(0, 34), "0")
        self.assertEqual(fetch.child(20, 8).child(17, 5).text(17, 6), "2")

    def test_truncated_text_does_not_fall_back_to_mime(self):
        reader = ActiveSync.__new__(ActiveSync)
        reader.command = Mock(return_value=response(
            n(17, 10, n(17, 6, text="2"), n(17, 13, text="1"))))
        with self.assertRaises(ProtocolError):
            reader.body("folder", "remote")
        self.assertEqual(reader.command.call_count, 1)

    def test_attachment_only_fetch_handles_binary_and_base64(self):
        for data in (b"\x00\xff\x03", "AP8D"):
            reader = ActiveSync.__new__(ActiveSync)
            reader.command = Mock(return_value=response(n(20, 12, text=data)))
            self.assertEqual(reader.attachment("ref2"), b"\x00\xff\x03")
            fetch = reader.command.call_args.args[1].child(20, 6)
            self.assertEqual(fetch.text(17, 17), "ref2")
            self.assertIsNone(fetch.child(0, 13))

    def test_same_named_files_and_content_id_are_not_conflated(self):
        parts = [("report.pdf","application/pdf",88,"id",False,ref) for ref in ("first","second")]
        one,two = list(descriptors(parts))
        self.assertNotEqual(one[0]["section"], two[0]["section"])
        self.assertFalse(one[0]["is_inline"])
        self.assertEqual(two[1], "second")
