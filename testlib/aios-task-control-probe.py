"""Model-free one-shot transport contract fixture, no AIOS service."""
import importlib.util
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import unittest

spec = importlib.util.spec_from_file_location("control", os.path.join(os.path.dirname(__file__), "../scripts/aios-task-control.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Contract(unittest.TestCase):
    def setUp(self):
        self.pin = {"schema":"aios.task-control.pin.v1","socket":"/tmp/fixture.sock","uid":os.getuid(),
                    "task":"task_1","graph":"a"*64}
        self.op = "stop"
        self.reply = {"ok":True,"task":self.pin["task"],"operation":self.op,"graph":self.pin["graph"],
                      "status":"OK","value":{"state":"STOPPED_LOCAL","local_fence":"CONFIRMED","provider_cancel":"NOT_CONFIRMED"},"authority":"NONE"}

    def test_identity_and_malformed(self):
        self.assertEqual(m.validate_reply(self.reply,self.pin,self.op),self.reply)
        for k,v in [("task","task_2"),("graph","b"*64),("operation","plan"),("authority","WRITE"),("ok",False),("status","DENIED"),
                    ("value",{"state":"STOPPED_LOCAL","local_fence":"CONFIRMED","provider_cancel":"CONFIRMED"})]:
            with self.subTest(k=k),self.assertRaises(ValueError):
                m.validate_reply({**self.reply,k:v},self.pin,self.op)
        with self.assertRaises(ValueError):
            m.strict_json(b'{"ok":true,"ok":false}')
        with self.assertRaises(ValueError):
            m.validate_pin({**self.pin,"socket":"https://example.com"})

    def fixture(self, response, *, wrong_uid=False):
        with tempfile.TemporaryDirectory() as d:
            p={**self.pin,"socket":os.path.join(d,"s")}
            if wrong_uid:
                p["uid"]=os.getuid()+1
            seen=[]
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as server:
                server.bind(p["socket"]);server.listen(2);server.settimeout(2)
                def reply():
                    try:
                        with server.accept()[0] as conn:
                            conn.settimeout(2)
                            h=conn.recv(4)
                            if not h:return
                            n=struct.unpack("!I",h)[0]
                            b=b""
                            while len(b)<n:
                                x=conn.recv(n-len(b))
                                if not x:return
                                b+=x
                            seen.append(json.loads(b))
                            if response is not None:conn.sendall(response)
                    except OSError:pass
                t=threading.Thread(target=reply);t.start()
                out=m.exchange(p,self.op,timeout=1)
                t.join(3);self.assertFalse(t.is_alive())
            return out,seen

    def test_socket_peer_and_one_shot(self):
        data=json.dumps(self.reply).encode();frame=struct.pack("!I",len(data))+data
        out,seen=self.fixture(frame)
        self.assertEqual(out,self.reply)
        self.assertEqual(seen,[{"schema":"aios.task-control.v1","task":"task_1","operation":"stop"}])
        out,seen=self.fixture(frame,wrong_uid=True)
        self.assertEqual(out["status"],"UNKNOWN");self.assertEqual(seen,[])
        for frame in [None,struct.pack("!I",131073),struct.pack("!I",3)+b"???",struct.pack("!I",20)+b"{}"]:
            with self.subTest(frame=frame):
                out,seen=self.fixture(frame)
                self.assertEqual(out["status"],"UNKNOWN")
                self.assertEqual(len(seen),1)


if __name__=="__main__":
    unittest.main()
