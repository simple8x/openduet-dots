#!/usr/bin/env python3
"""Observe an actual previously committed AIOS public writer and reverify.

No Timon client, agent launch, provider API, publication, or mutable-workspace
execution. Original authority/evidence stores are read-only snapshots.
"""
from contextlib import closing
import hashlib,json,os,re,sqlite3,stat,subprocess,sys
from pathlib import Path

PINS={'aios':('a46d6af9b1a936142f9f7a076d6a4b07139213bc','7f59e8b7417d2770ee81a145f2b2a030b3903536'),
      'timon':('0a185945df9a5fbd0956e4729d1c4bb1de8f26ac','2ac0faccf0738076a714295283b28286b58381a2'),
      'orchestra':('777e41dd52edbf01456f7438d4d7dbb56ad7b375','a023a30dae01b58da8a3f187a2ce7216a11941e0')}
ENV={'PATH':'/usr/local/bin:/usr/bin:/bin','LANG':'C.UTF-8','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_NOSYSTEM':'1','GIT_NO_REPLACE_OBJECTS':'1','GIT_TERMINAL_PROMPT':'0'}
class Hold(ValueError):pass
def require(x,msg):
    if not x:raise Hold(msg)
def sha(b):return hashlib.sha256(b).hexdigest()
def jbytes(x):return json.dumps(x,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()
def private_dir(p):
    p=Path(p);require(p.is_absolute() and p.resolve(strict=True)==p,'noncanonical directory')
    s=p.lstat();require(stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and not s.st_mode&0o077,'private root required');return p
def private_file(p):
    p=Path(p);s=p.lstat()
    require(p.resolve(strict=True)==p and stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and not s.st_mode&0o077 and s.st_nlink==1,'unsafe private source fact')
    return p
def bounded(p,maxsize=1024*1024):
    p=private_file(p)
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as f:
        st=os.fstat(f.fileno());require(stat.S_ISREG(st.st_mode) and st.st_size<=maxsize,'oversized fact')
        raw=f.read(maxsize+1);require(len(raw)==st.st_size,'source fact changed');return raw
def read_json(p):return json.loads(bounded(p))
def newfile(p,raw):
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
    fd=os.open(p.parent,os.O_RDONLY|os.O_DIRECTORY)
    try:os.fsync(fd)
    finally:os.close(fd)
def git(repo,*args):
    r=subprocess.run(['/usr/bin/git','-c','core.hooksPath=/dev/null','-C',str(repo),*args],env=ENV,capture_output=True,timeout=30)
    require(r.returncode==0,'trusted git command failed');return r.stdout
def pinned(p,name):
    p=Path(p);require(p.is_absolute() and p.resolve(strict=True)==p and p.is_dir(),'noncanonical pinned checkout')
    commit,tree=PINS[name]
    require(git(p,'rev-parse','HEAD').strip().decode()==commit and git(p,'rev-parse',commit+'^{tree}').strip().decode()==tree,'pinned '+name+' source mismatch')
    return p
def aios_snapshot(plan,root,phase):
    repo=pinned(plan['aios_source'],'aios');dest=root/(phase+'-aios');dest.mkdir(mode=0o700);count=total=0
    for row in git(repo,'ls-tree','-rz',PINS['aios'][0]).split(b'\0'):
        if not row:continue
        meta,raw=row.split(b'\t',1);mode,kind,oid=meta.decode().split();rel=raw.decode('utf-8');p=Path(rel)
        if not (rel.startswith('core/vnext_') or rel in ('core/__init__.py','scripts/__init__.py') or rel.startswith('scripts/dr_reset_')) or not rel.endswith('.py'):continue
        require(mode in ('100644','100755') and kind=='blob' and not p.is_absolute() and '..' not in p.parts and re.fullmatch('[0-9a-f]{40}',oid),'unsafe pinned source entry')
        data=git(repo,'cat-file','blob',oid);total+=len(data);count+=1
        require(total<=8*1024*1024 and count<=300,'source exceeds bound')
        f=dest/p;f.parent.mkdir(parents=True,exist_ok=True);newfile(f,data)
    require(count>20,'incomplete AIOS snapshot');sys.path.insert(0,str(dest))
def read_db(p):
    p=private_file(p);db=sqlite3.connect(p.as_uri()+'?mode=ro',uri=True);db.row_factory=sqlite3.Row;return db
def one(db,query,args=()):
    rows=db.execute(query,args).fetchall();require(len(rows)==1,'expected one exact record');return rows[0]
def backup(db,p):
    with closing(sqlite3.connect(p)) as dst:db.backup(dst)
    p.chmod(0o600)
def original_reply(plan,root):
    aios_snapshot(plan,root,'receipt');pinned(plan['orchestra_source'],'orchestra')
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat
    from core.vnext_authority import Kernel,Principal,Denied,digest
    from core.vnext_ledger import Ledger
    from core.vnext_anchor import FixtureAnchor
    from core.vnext_repo_review import _plan,_observed,_decision
    from core.vnext_git_capture import capture
    from core.vnext_repo_decision import suite_cases
    from scripts.dr_reset_timon_writer_reconcile import recover_receipt
    src=private_dir(plan['existing_root']);state=private_dir(src/'controller')
    require((state/'attempt').is_dir(),'missing original one-shot attempt')
    keys=read_json(state/'fixture-keys.json');require(set(keys)=={'owner','issuer','worker','broker','oracle','witness','receiver'},'unexpected fixture role registry')
    principals={n:Principal(n,Ed25519PrivateKey.from_private_bytes(bytes.fromhex(v)).public_key().public_bytes(Encoding.Raw,PublicFormat.Raw)) for n,v in keys.items()};del keys
    copy=root/'proof-replay';copy.mkdir(mode=0o700)
    for name in ('ledger.sqlite','anchor.sqlite','receiver.sqlite'):
        with closing(read_db(state/name)) as db:db.execute('BEGIN');backup(db,copy/name)
    def no_active(*_):raise Denied('existing public writer cannot seek new ACTIVE')
    k=Kernel(Ledger(copy/'ledger.sqlite'),principals,no_active,anchor=FixtureAnchor(copy/'anchor.sqlite'))
    with k._transaction() as db:
        row=one(db,'SELECT id,state,submission FROM effects')
        require(row['state']=='TERMINAL' and row['submission'],'not a committed terminal public writer')
        sub=json.loads(row['submission']);op=sub['operation'];effect=row['id']
        require(op==plan['expected_operation'],'wrong existing operation')
        final=json.loads(one(db,"SELECT envelope FROM proofs WHERE subject=? AND kind='repo-writer-finalize'",(effect,))[0])
    recovered=recover_receipt(k,copy/'receiver.sqlite',effect,plan['source_git_dir'])
    require(recovered['state']=='TERMINAL' and recovered['previous_state']=='TERMINAL','terminal receipt replay refused')
    p=recovered['plan'];receipt=recovered['receipt'];data=recovered['data'];pid=digest(p)
    with k._transaction() as db:
        rec=_plan(k,db,pid);obs=_observed(k,db,rec);require(obs is not None,'missing independent observation')
        dec=_decision(k,db,rec,obs);require(dec is not None and dec['verification']=='PASS','missing independent PASS')
    require(k.finalize_repo_writer(final)=='PASS','terminal signature replay refused')
    o=obs['observation'];require(capture(plan['candidate_git_dir'],p,o['candidate_commit'])==o,'actual exact candidate differs')
    require(len(o['changes'])==1 and o['changes'][0]['path']==p['scope'][0]['path'] and o['changes'][0]['after']['sha256']==sha(data),'candidate does not match actual committed source')
    raw=bounded(src/'suite.json');cases=suite_cases(raw);require(sha(raw)==p['suite'],'original signed suite differs')
    newfile(root/'public-suite.json',raw)
    facts={'plan':p,'observation':o,'observation_proof':obs['proof'],'review_proof':dec['proof'],'operation':op,
           'artifact_sha256':sha(data),'receipt_sha256':digest(receipt),'suite_sha256':sha(raw)}
    factraw=jbytes(facts);newfile(root/'public-facts.json',factraw)
    proof=receipt['body']['proposal']
    require(proof['route']=='opencode/deepseek-v4.1-flash-free' and proof['free_only'] is True and type(proof['total_cost_usd']) is int and proof['total_cost_usd']==0,'strict writer route not proven')
    return {'stage':'public-receipt','verdict':'PASS','terminal':'PASS','operation':op,'effect':effect,'mission':proof['mission'],
            'artifact_sha256':sha(data),'receipt_sha256':digest(receipt),'review_proof':dec['proof'],'suite_sha256':p['suite'],'runner_sha256':p['runner'],'facts_sha256':sha(factraw),
            'candidate_sha':o['candidate_commit'],'tree_sha':o['candidate_tree'],'base_sha':p['base_commit'],'cases':len(cases),
            'cost_usd':0,'free_only':True,'new_model_calls':0,'authority':'NONE',**{n:v[0] for n,v in PINS.items()}}
def review(plan,root):
    aios_snapshot(plan,root,'review');orchestra=pinned(plan['orchestra_source'],'orchestra')
    from core.vnext_authority import digest
    from core.vnext_repo_decision import validate_decision
    from scripts.dr_reset_repo_verify import run_review
    row=read_json(root/'02-receipt.json');require(row['state']=='OBSERVED' and row['plan_digest']==plan['plan_digest'],'missing bound controller receipt');r=row['receipt']
    raw=bounded(root/'public-facts.json');require(sha(raw)==r['facts_sha256'],'public receipt facts changed');f=json.loads(raw)
    p=f['plan'];o=f['observation'];require(f['operation']==r['operation']==plan['expected_operation'] and f['artifact_sha256']==r['artifact_sha256'] and f['receipt_sha256']==r['receipt_sha256'] and f['review_proof']==r['review_proof'] and p['suite']==r['suite_sha256'] and p['runner']==r['runner_sha256'],'independent review identity mismatch')
    require((o['candidate_commit'],o['candidate_tree'],p['base_commit'])==(r['candidate_sha'],r['tree_sha'],r['base_sha']),'candidate identity changed')
    run=root/'oracle-run';run.mkdir(mode=0o700)
    decision=run_review(p,o,f['observation_proof'],Path(plan['candidate_git_dir']),orchestra/'.git',Path(plan['deps']),root/'public-suite.json',run)
    require(validate_decision(decision,p,{'observation':o,'proof':f['observation_proof']})=='PASS' and decision['source_read_only'] is True and decision['source_unchanged'] is True and len(decision['cases'])==r['cases'],'independent Orchestra HOLD or FAIL')
    newfile(root/'public-review-decision.json',jbytes(decision))
    return {'stage':'public-review','verdict':'PASS','aios':PINS['aios'][0],'orchestra':PINS['orchestra'][0],
            **{k:r[k] for k in ('operation','artifact_sha256','receipt_sha256','review_proof','suite_sha256','runner_sha256','facts_sha256','candidate_sha','tree_sha','base_sha','cases')},
            'source_read_only':True,'source_unchanged':True,'failed':0,'skipped':0,'new_model_calls':0,'decision_sha256':digest(decision),'evidence_id':decision['evidence_id']}
def main():
    phase=sys.argv[1] if len(sys.argv)>1 else ''
    try:
        require(os.getuid()!=0 and len(sys.argv)==3 and phase in ('public-receipt','public-review'),'non-root observe-only phase required')
        os.umask(0o077);root=private_dir(sys.argv[2]);plan=read_json(root/'plan.json')
        require(plan['root']==str(root) and plan['scope']=='COMMITTED_PUBLIC_WRITER_OBSERVE_ONLY' and plan['publish'] is False and plan['pins']=={n:v[0] for n,v in PINS.items()},'wrong public writer plan')
        os.environ.clear();os.environ.update(ENV);os.environ['HOME']=str(root)
        result={'public-receipt':original_reply,'public-review':review}[phase](plan,root)
        print(json.dumps(result,separators=(',',':')));return 0
    except Exception as e:
        print(json.dumps({'stage':phase,'error':str(e)[:180] if isinstance(e,Hold) else type(e).__name__,'retry':False}));return 1
if __name__=='__main__':raise SystemExit(main())
