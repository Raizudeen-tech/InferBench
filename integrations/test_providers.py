"""Offline tests for the optional SageMaker bridge. No cloud SDK required."""
from concurrent.futures import ThreadPoolExecutor
import io
import json
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler

from .providers import _Gateway, Route, bridge


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.mock = Mock()
        self.mock.invoke_endpoint.side_effect = lambda **kwargs: {
            "Body": io.BytesIO(b'{"result":"answer"}')
        }
        self.route = Route(
            "fixture", target_model="small", variant="blue",
            encode=lambda data: {"inputs": data["messages"][0]["content"]},
            decode=lambda data: {"choices": [{"message": {"content": data["result"]}}]},
        )
        self.body = json.dumps({"stream": False, "model": "alias",
                                "messages": [{"role": "user", "content": "example"}]}).encode()

    def test_loopback_and_mapping(self):
        with patch("integrations.providers._client", return_value=self.mock):
            with bridge(region="unused", routes={"alias": self.route}, attempts=1) as (url, token):
                opener = build_opener(ProxyHandler({}))
                req = Request(url + "/chat/completions", self.body)
                with self.assertRaises(HTTPError) as caught:
                    opener.open(req, timeout=4)
                caught.exception.close()
                self.assertEqual(caught.exception.code, 401)
                self.mock.invoke_endpoint.assert_not_called()
                req.add_header("Authorization", "Bearer " + token)
                with opener.open(req, timeout=4) as reply:
                    self.assertEqual(json.load(reply)["choices"][0]["message"]["content"], "answer")
                self.mock.invoke_endpoint.assert_called_once()
                params = self.mock.invoke_endpoint.call_args.kwargs
                self.assertEqual(json.loads(params["Body"]), {"inputs": "example"})
                self.assertEqual(params["EndpointName"], "fixture")
                self.assertEqual(params["TargetModel"], "small")
                self.assertEqual(params["TargetVariant"], "blue")
        self.mock.close.assert_called_once()

    def test_failures_cannot_bypass_limit(self):
        self.mock.invoke_endpoint.side_effect = ValueError("private data")
        gateway = _Gateway(self.mock, {"alias": self.route}, 2)
        auth = ("Bearer " + gateway.token).encode()
        self.assertEqual(gateway.dispatch(auth, self.body.replace(b"alias", b"other"))[0], 403)
        self.assertEqual(gateway.dispatch(auth, self.body.replace(b"false", b"true"))[0], 400)
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = list(pool.map(lambda _: gateway.dispatch(auth, self.body), range(8)))
        self.assertEqual(replies.count((502, b"")), 2)
        self.assertEqual(replies.count((429, b"")), 6)
        self.assertEqual(self.mock.invoke_endpoint.call_count, 2)
