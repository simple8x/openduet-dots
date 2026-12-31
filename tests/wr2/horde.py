"""Exactly one B28 anonymous public fixture. Read actual durable bytes, never substitute expected bytes."""
import os,sys,json,sqlite3,base64,hashlib
from pathlib import Path
assert os.geteuid()!=0
aios=Path(sys.argv[1]).resolve();root=Path(sys.argv[2]).resolve()
sys.path.insert(0,str(aios))
from scripts.dr_reset_horde_stage import run
from core import vnext_horde_contract as cfg
assert os.environ.get('WR2_LIVE_PUBLIC_APPROVED')=='1'
assert cfg.MODEL=='koboldcpp/Llama-3.2-3B-Instruct' and cfg.ROUTE=='aihorde-anonymous-public-fixture'
result=run(root)
if result.get('verdict')!='PASS':
 print(json.dumps({'status':'HOLD','result':result}));sys.exit(2)
assert result['graph_status']['state']=='TERMINAL_PASS' and result['total_cost_usd']==0 and result['cases']==3
assert result['provider']==cfg.ROUTE and result['model']==cfg.MODEL
with sqlite3.connect((root/'controller'/'receiver.sqlite').as_uri()+'?mode=ro',uri=True) as db:
 r=db.execute('SELECT data,proof FROM proposal_artifacts WHERE operation=?',(result['operation'],)).fetchone()
 raw=db.execute("SELECT response FROM horde_attempts WHERE operation=? AND state='OBSERVED'",(result['operation'],)).fetchone()
 assert db.execute('SELECT count(*) FROM horde_attempts').fetchone()[0]==1
 assert r is not None and raw is not None and cfg.check_response(raw[0])==(r[0],json.loads(r[1]))
 assert hashlib.sha256(raw[0]).hexdigest()==result['response_sha256']
print(json.dumps({'status':'PASS_WR2_HORDE_REAL','result':result,'artifactBase64':base64.b64encode(r[0]).decode(),'artifactSha256':hashlib.sha256(r[0]).hexdigest(),'attempts':1}))
