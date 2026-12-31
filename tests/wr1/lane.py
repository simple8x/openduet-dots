"""WR1 event-bound B33 integration, only in disposable root CI; no actual provider."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import uuid
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

AIOS = Path(sys.argv[1]).resolve()
TIMON = Path(sys.argv[2]).resolve()
OBSERVER = Path(sys.argv[3]).resolve()
sys.path.insert(0,str(AIOS))
os.environ["B32_TIMON_CHECKOUT"] = str(TIMON)
from tests.dr_reset import test_b32_cf_bridge_receiver as b32
from core.vnext_authority import Denied, digest
from tests.dr_reset.test_public_writer import BEFORE, A, RAW

O = (47205,47205,())
def proc(args,ids,**kwargs):
    return subprocess.run(args,capture_output=True,text=True,timeout=90,cwd="/",**b32.as_ids(ids),**kwargs)
def refuse(action):
    try: action()
    except Denied: return
    raise AssertionError("unexpected AIOS acceptance")
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()

# Input is provided only by the authorized offline adapter after a fresh WR start.
# The event is data, never a shell command, path or permit. Derive the actual
# Timon mission from the full committed event bytes; B32 signs and checks it.
assignment=json.loads(sys.stdin.readline())
rec=assignment['record'];event_hash=assignment['event_hash']
canonical=(json.dumps(rec,sort_keys=True,separators=(',',':'),ensure_ascii=False)+'\n').encode()
assert hashlib.sha256(canonical).hexdigest()==event_hash
assert rec['type']=='task.assigned' and rec['role']=='planner' and rec['fence']==0
contract=rec['payload']['contract']
assert contract['file']=='core/vnext_ipc.py' and BEFORE.replace(contract['find'].encode(),contract['replace'].encode(),1)==A
mission=str(uuid.uuid5(uuid.NAMESPACE_URL,'openduet:wr1:'+event_hash))
b32.MISSION=b32.b30.MISSION=mission
os.environ['GIT_AUTHOR_DATE']=os.environ['GIT_COMMITTER_DATE']='2026-01-01T00:00:00Z'
assert os.geteuid()==0, "B33 real multi-UID gate requires disposable root runner"
base=Path(tempfile.mkdtemp(prefix="b33-e2e-",dir="/tmp"));base.chmod(0o755)
w=None
try:
    w=b32.World32(base/"state",budget=2,ids=b32.Ids(b32.MULTI),base=base/"lane")
    assert (w.plan['base_commit'],w.plan['base_tree'])==(rec['pin']['base'],rec['pin']['tree'])
    w.setup()
    # Event hash appears in real Timon request bytes; exact A is the synthetic
    # provider response, and its raw response SHA is checked at the AIOS ledger.
    ask=b32.chat([{"role":"user","content":"WR1 assignment "+event_hash}],tools=b32.TOOLS)
    second=b32.turn2();second['messages'][0]['content']='WR1 assignment '+event_hash
    response=b32.answer(content=A.decode(),cid="fixture-turn2")
    r=w.run([ask,second],[b32.answer(content=None,finish="tool_calls",tool_calls=b32.TOOL),response])
    assert r["wire"]==2 and w.wire_count()==2 and b32.recovered(r)==("VERIFIED",[(1,"COMPLETED"),(2,"COMPLETED")])
    # The original journal inode was written by T under 0700/0600. A trusted
    # fixture operator grants O read-only group access only AFTER closed.
    j=w.journal();before=j.stat();original=j.read_bytes()
    assert before.st_uid==b32.MULTI["T"][0] and before.st_mode&0o777==0o600
    os.chown(w.jdir,-1,O[1]);w.jdir.chmod(0o750)
    os.chown(j,-1,O[1]);j.chmod(0o640)
    # Bridge profile contains public binding data only; not the receiver key.
    w.profile.chmod(0o644)
    odir=base/"observer-private";odir.mkdir(mode=0o700);os.chown(odir,O[0],O[1])
    key=odir/"observer.key";key.write_text(w.observer_key.private_bytes_raw().hex());os.chown(key,O[0],O[1]);key.chmod(0o600)
    ctx={"version":"orchestra.timon-journal-observer.staging.v1","observer":w.observers[0][0],"observer_uid":O[0],"observer_gid":O[1],
         "observer_public_key":w.observers[0][1],"timon_uid":b32.MULTI["T"][0],"profile_uid":b32.MULTI["R"][0],"source_uid":0,
         "expected":{"store":w.h.ledger.store_id,"effect":w.effect,"operation":w.sub["operation"],"admission":w.admission,
                     "session":w.session_id(),"mission":b32.MISSION,"agent":b32.AGENT,"bridge_profile_sha256":sha(w.profile),"fence_profile_sha256":sha(w.fence),
                     "authority_signer":"receiver","authority_key":w.pub},
         "journal_dir":str(w.jdir),"profile_path":str(w.profile),"fence_path":str(w.fence),"timon_source_dir":str(TIMON/"orchestrator/src"),
         "key_path":str(key),"max_journal_bytes":1048576}
    config=base/"config.json";config.write_text(json.dumps(ctx,separators=(",",":"),ensure_ascii=False));config.chmod(0o644)
    # O can read but not modify the original. T and R cannot read O's key,
    # O cannot read R's key or access R's socket.
    probe="import os,sys,json;print(json.dumps([os.access(p,os.R_OK) for p in sys.argv[1:]]+[os.access(sys.argv[1],os.W_OK)]))"
    assert json.loads(proc([sys.executable,"-I","-c",probe,str(j),str(w.key_path)],O).stdout)==[True,False,False]
    for ids in (b32.MULTI["T"],b32.MULTI["R"],b32.A_IDS):
        assert json.loads(proc([sys.executable,"-I","-c",probe,str(key)],ids).stdout)==[False,False]
    args=["node","--experimental-transform-types",str(OBSERVER),str(config)]
    positive=proc(args,O);assert positive.returncode==0,positive.stderr
    att=json.loads(positive.stdout);assert att["body"]["journal_sha256"]==hashlib.sha256(original).hexdigest()
    assert j.stat().st_ino==before.st_ino and j.read_bytes()==original
    sends=w.ledger_sends2()
    assert len(sends)==2 and sends[1]['response_sha256']==hashlib.sha256(response['body'].encode()).hexdigest()
    assert att['body']['mission']==mission and att['body']['operation']==w.sub['operation']
    assert [json.loads(x)['sha256'] for x in w.wire.read_text().splitlines()]==[x['request_sha256'] for x in sends]
    refuse(lambda:w.h.kernel.receive_cooperative(w.receipt(w.proof2(sends))))
    tampered={**att,"body":{**att["body"],"journal_sha256":"0"*64}}
    refuse(lambda:w.h.kernel.receive_cooperative(w.receipt(w.proof2(sends,attestation=tampered))))
    # A different signed context still fails the observer (root config controls expected session).
    bad={**ctx,"expected":{**ctx["expected"],"session":"0"*64}};config.write_text(json.dumps(bad,separators=(",",":"),ensure_ascii=False))
    neg=proc(args,O);assert neg.returncode==2 and not neg.stdout and "session mismatch" in neg.stderr
    config.write_text(json.dumps(ctx,separators=(",",":"),ensure_ascii=False))
    # Missing CLOSE must not mint, even when B31 recovery reports all sends complete.
    j.write_bytes(b"\n".join(original.rstrip(b"\n").split(b"\n")[:-1])+b"\n")
    neg=proc(args,O);assert neg.returncode==2 and not neg.stdout and "not cleanly closed" in neg.stderr
    j.write_bytes(original)
    proof=w.proof2(sends,attestation=att)
    assert proof['artifact_sha256']==hashlib.sha256(A).hexdigest()
    receipt=w.receipt(proof)
    assert w.h.kernel.receive_cooperative(receipt)=="OBSERVED"
    assert len(w.h.sql("SELECT 1 FROM proofs WHERE subject=? AND kind='receipt'",(w.effect,)))==1
    assert w.wire_count()==2
    print(json.dumps({"status":"PASS_WR1_LANE","event_hash":event_hash,"room":rec['room'],"task":rec['taskId'],"event":rec['eventId'],"mission":mission,"base":w.plan['base_commit'],"tree":w.plan['base_tree'],"plan":digest(w.plan),"effect":w.effect,"operation":w.sub['operation'],"session":w.session_id(),"receipt_sha256":digest(receipt),"candidate_sha256":proof['artifact_sha256'],"attestation_sha256":digest(att),"operator_actions_per_mission":3,"observer_uid":O[0],"timon_uid":b32.MULTI["T"][0],"receiver_uid":b32.MULTI["R"][0],"timon_journal_inode":before.st_ino,"journal_sha256":sha(j),"fake_wire":2,"external_model_calls":0,"aios":"OBSERVED","production":"HOLD"}))
finally:
    if w is not None: w.close()
    shutil.rmtree(base)
