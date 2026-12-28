#!/usr/bin/env python3
"""Pinned staging adapters: AIOS authority -> Timon proposal -> Orchestra verifier.
Not a generic repo writer, server, scheduler, or publication tool.
"""
from contextlib import closing
import hashlib, json, os, re, sqlite3, stat, subprocess, sys
from pathlib import Path

PINS = {
    "aios": ("6def63d134f00a1fa48fea44479701f6bad24942", "9a9adf59450158bd00ff24d3f30bce56916a41f8"),
    "timon": ("0a185945df9a5fbd0956e4729d1c4bb1de8f26ac", "2ac0faccf0738076a714295283b28286b58381a2"),
    "orchestra": ("777e41dd52edbf01456f7438d4d7dbb56ad7b375", "a023a30dae01b58da8a3f187a2ce7216a11941e0"),
}
BEFORE = b"import sys\na,b=map(int,sys.stdin.read().split())\nprint(a-b)\n"
AFTER = b"import sys\na,b=map(int,sys.stdin.read().split())\nprint(a+b)\n"
ENV = {"PATH":"/usr/local/bin:/usr/bin:/bin", "LANG":"C.UTF-8", "GIT_CONFIG_GLOBAL":"/dev/null",
       "GIT_CONFIG_NOSYSTEM":"1", "GIT_NO_REPLACE_OBJECTS":"1", "GIT_TERMINAL_PROMPT":"0"}
class Hold(ValueError): pass
def require(x, msg):
    if not x: raise Hold(msg)
def sha(data): return hashlib.sha256(data).hexdigest()
def jbytes(x): return json.dumps(x,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode()
def artifact_tree(data):
    return sha(jbytes([{"path":"candidate.py","sha256":sha(data),"bytes":len(data)}]))
def private_dir(p):
    p=Path(p); require(p.is_absolute() and p.resolve(strict=True)==p,"noncanonical directory")
    st=p.lstat(); require(stat.S_ISDIR(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,"directory is not private")
    return p
def bounded(p, maxsize=1024*1024):
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as f:
        st=os.fstat(f.fileno()); require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077 and st.st_nlink==1 and st.st_size<=maxsize,"unsafe private fact")
        b=f.read(maxsize+1); require(len(b)<=maxsize,"oversize fact"); return b
def read_json(p): return json.loads(bounded(p))
def newfile(p,data):
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as f: f.write(data); f.flush(); os.fsync(f.fileno())
    fd=os.open(Path(p).parent,os.O_RDONLY|os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)
def git(repo,*args):
    p=subprocess.run(["/usr/bin/git","-c","core.hooksPath=/dev/null","-C",str(repo),*args],
        env=ENV,capture_output=True,timeout=30)
    require(p.returncode==0,"trusted git command failed")
    return p.stdout
def pinned(repo,name):
    repo=Path(repo)
    require(repo.is_absolute() and repo.resolve(strict=True)==repo and repo.is_dir(),"noncanonical source checkout")
    commit,tree=PINS[name]
    require(git(repo,"rev-parse","HEAD").strip().decode()==commit and git(repo,"rev-parse",commit+"^{tree}").strip().decode()==tree,"pinned "+name+" identity mismatch")
    return repo,commit
def snapshot(repo,name,dest):
    """Copy only exact Python source blobs, never mutable checkout files."""
    repo,commit=pinned(repo,name)
    dest.mkdir(mode=0o700)
    total=0; count=0
    for row in git(repo,"ls-tree","-rz",commit).split(b"\0"):
        if not row: continue
        meta,raw=row.split(b"\t",1); mode,kind,oid=meta.decode().split()
        rel=raw.decode("utf-8"); p=Path(rel)
        wanted=(name=="aios" and (rel.startswith("core/vnext_") or rel=="core/__init__.py" or rel.startswith("scripts/dr_reset_") or rel=="scripts/__init__.py")
                or name=="orchestra" and rel.startswith("orchestra/"))
        if not wanted or not rel.endswith(".py"): continue
        require(mode in ("100644","100755") and kind=="blob" and not p.is_absolute() and ".." not in p.parts and re.fullmatch(r"[0-9a-f]{40}",oid),"invalid pinned source entry")
        data=git(repo,"cat-file","blob",oid); total+=len(data); count+=1
        require(total<=8*1024*1024 and count<=300,"component source exceeds staging bound")
        target=dest/p; target.parent.mkdir(parents=True,exist_ok=True); newfile(target,data)
    require(count>10,"incomplete component snapshot")
    return dest
def load_component(plan,root,phase,name):
    dest=root/(phase+"-"+name)
    sys.path.insert(0,str(snapshot(plan[name+"_source"],name,dest)))
def read_db(path):
    path=Path(path); st=path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077 and st.st_nlink==1 and path.resolve()==path,"unsafe proof database")
    db=sqlite3.connect(path.as_uri()+"?mode=ro",uri=True,timeout=10)
    db.row_factory=sqlite3.Row
    return db
def single(db,query,args=()):
    rows=db.execute(query,args).fetchall(); require(len(rows)==1,"expected one exact proof row"); return rows[0]
def backup(src,dest):
    with closing(sqlite3.connect(dest)) as out: src.backup(out)
    os.chmod(dest,0o600)
def verify_proposal(source,root,expected=None):
    """Read original settled evidence; replay signed validation only on copies."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat
    from core.vnext_authority import Kernel,Principal,Denied,digest,TIMON_CAPABILITY,TIMON_MANIFEST,POLICY
    from core.vnext_ledger import Ledger
    from core.vnext_anchor import FixtureAnchor
    from core.vnext_oracle_contract import check_decision,hash_json
    from scripts.dr_reset_timon_stage import SUITE
    state=private_dir(source/"controller"/"state")
    require((state/"attempt").is_dir(),"missing original one-shot marker")
    keys=read_json(state/"fixture-keys.json")
    require(set(keys)=={"owner","issuer","worker","broker","oracle","witness","receiver"},"unexpected fixture principals")
    principals={name:Principal(name,Ed25519PrivateKey.from_private_bytes(bytes.fromhex(value)).public_key().public_bytes(Encoding.Raw,PublicFormat.Raw)) for name,value in keys.items()}
    del keys
    proofcopy=root/"proof-replay"; proofcopy.mkdir(mode=0o700)
    with closing(read_db(state/"ledger.sqlite")) as db, closing(read_db(state/"anchor.sqlite")) as w, closing(read_db(state/"receiver.sqlite")) as r:
        db.execute("BEGIN"); w.execute("BEGIN"); r.execute("BEGIN")
        row=single(db,"SELECT * FROM effects"); require(row["state"]=="TERMINAL" and row["submission"] and row["receipt"] and row["decision"],"not a proven terminal proposal")
        sub=json.loads(row["submission"]); op=sub["operation"]
        require(re.fullmatch("[0-9a-f]{64}",op) and (expected is None or op==expected),"wrong operation")
        c=json.loads(single(db,"SELECT body FROM contracts WHERE digest=?",(row["contract"],))[0])
        receipt=json.loads(row["receipt"]); proposal=receipt["body"]["proposal"]
        decision=json.loads(single(db,"SELECT envelope FROM proofs WHERE kind='artifact-decision' AND subject=?",(row["id"],))[0])
        require(c["capability"]==TIMON_CAPABILITY and c["manifest"]==TIMON_MANIFEST and c["policy"]==POLICY and c["cost_usd"]==0 and c["max_attempts"]==1 and c["oracle_suite"]==hash_json(SUITE),"wrong fixture contract")
        store=single(db,"SELECT value FROM metadata WHERE name='store_id'")[0]
        wh=single(w,"SELECT head,pending FROM stores WHERE store=?",(store,))
        require(wh["pending"] is None and wh["head"]==Ledger.state_digest(db),"original witness head mismatch")
        require(single(w,"SELECT submission FROM receiver_ops WHERE store=? AND operation=?",(store,op))[0]==digest(sub),"receiver reservation mismatch")
        a=single(r,"SELECT * FROM proposal_artifacts WHERE operation=?",(op,))
        attempt=single(r,"SELECT operation,mission,state FROM timon_attempts")
        applied=single(r,"SELECT * FROM applied WHERE operation=?",(op,))
        require(attempt["operation"]==op and attempt["state"]=="OBSERVED" and attempt["mission"]==proposal["mission"],"missing observed Timon attempt")
        # The SQLite receipt and artifact must be the exact committed values.
        require(json.loads(applied[1])==sub and json.loads(applied[2])==receipt and json.loads(a["proof"])==proposal,"receiver evidence differs")
        data=bytes(a["data"])
        require(data==AFTER and artifact_tree(data)==c["source"]==proposal["candidate_tree"] and artifact_tree(BEFORE)==c["proposal_input"]==proposal["input_tree"],"candidate content mismatch")
        require(proposal["route"]=="opencode/deepseek-v4.1-flash-free" and type(proposal["total_cost_usd"]) is int and proposal["total_cost_usd"]==0 and proposal["free_only"] is True and proposal["turn_complete"] is True,"strict free route not proven")
        require(check_decision(decision["body"],c["source"],c["oracle_suite"],c["oracle_runner"])=="PASS","original oracle did not pass")
        backup(db,proofcopy/"ledger.sqlite"); backup(w,proofcopy/"anchor.sqlite")
    def no_witness(*_): raise Denied("existing handoff cannot seek ACTIVE")
    kernel=Kernel(Ledger(proofcopy/"ledger.sqlite"),principals,no_witness,anchor=FixtureAnchor(proofcopy/"anchor.sqlite"))
    require(kernel.receive_cooperative(receipt)=="TERMINAL" and kernel.finalize_artifact(decision)=="PASS","signed terminal replay not validated")
    newfile(root/"proposal.bin",data)
    return {"stage":"timon","verdict":"PASS","operation":op,"effect":row["id"],"mission":proposal["mission"],
        "artifact_sha256":sha(data),"candidate_content_tree":artifact_tree(data),"input_content_tree":artifact_tree(BEFORE),
        "route":proposal["route"],"cost_usd":0,"free_only":True,"terminal":"PASS",
        "aios":PINS["aios"][0],"timon":PINS["timon"][0]}
def prepare(plan,root):
    load_component(plan,root,"prepare","orchestra")
    from orchestra.core.isolation import kernel_sandbox_available
    require(kernel_sandbox_available(),"Orchestra kernel sandbox unavailable; no model call")
    load_component(plan,root,"prepare","aios")
    if plan["mode"]=="launch":
        from core.vnext_timon_stage import TimonCLI
        w=private_dir(plan["workspace"]); require(not list(w.iterdir()),"Timon workspace not fresh")
        stage=root/"worker-stage"; stage.mkdir(mode=0o700); (stage/"controller").mkdir(mode=0o700)
        client=TimonCLI(plan["timon_repo"],plan["timon_state"],w,stage/"controller"/"home")
        client.preflight()
    else: private_dir(plan["existing_root"])
    return {"stage":"prepare","ready":True,"aios":PINS["aios"][0],"orchestra":PINS["orchestra"][0]}
def timon(plan,root):
    load_component(plan,root,"timon","aios")
    if plan["mode"]=="launch":
        from scripts import dr_reset_timon_stage
        stage=private_dir(root/"worker-stage")
        # AIOS owns the only provider dispatch; it creates its own durable
        # one-shot claim and enforces the pinned native strict/free route.
        old=sys.argv
        try:
            sys.argv=["dr_reset_timon_stage","--root",str(stage),"--workspace",plan["workspace"],"--timon-repo",plan["timon_repo"],"--timon-state",plan["timon_state"]]
            rc=dr_reset_timon_stage.main()
        finally: sys.argv=old
        require(rc==0,"Timon stage HOLD; inspect original attempt, never retry")
        result=verify_proposal(stage,root)
    else:
        result=verify_proposal(private_dir(plan["existing_root"]),root,plan["expected_operation"])
    return {**result,"mode":plan["mode"],"new_missions":1 if plan["mode"]=="launch" else 0}
def orchestra(plan,root):
    load_component(plan,root,"verify","orchestra")
    from orchestra.core.verification import Verifier
    from orchestra.core.store import Engine
    from orchestra.core import trusted,tree
    from orchestra.core.isolation import SandboxRunner
    recorded=read_json(root/"03-proposal.json")
    require(recorded["state"]=="OBSERVED" and recorded["plan_digest"]==plan["plan_digest"],"missing controller receipt")
    r=recorded["receipt"]; data=bounded(root/"proposal.bin",4096)
    require(data==AFTER and sha(data)==r["artifact_sha256"] and artifact_tree(data)==r["candidate_content_tree"],"proposal changed before verification")
    # The worker's .git is never imported. A trusted operator creates a clean
    # no-remote commit from the exact one-file payload, then pins its Git tree.
    repo=root/"candidate-git"; repo.mkdir(mode=0o700)
    git(repo,"init","-q","-b","stage")
    newfile(repo/"candidate.py",BEFORE)
    git(repo,"add","--","candidate.py")
    git(repo,"-c","user.name=Fixture","-c","user.email=fixture@invalid","commit","-qm","fixture base")
    base=git(repo,"rev-parse","HEAD").decode().strip()
    (repo/"candidate.py").write_bytes(data)
    git(repo,"add","--","candidate.py")
    git(repo,"-c","user.name=Fixture","-c","user.email=fixture@invalid","commit","-qm","exact observed proposal")
    candidate=git(repo,"rev-parse","HEAD").decode().strip()
    obj=tree.exact_object_identity(str(repo),candidate); ts=obj["tree"]
    require(obj["parents"]==[base] and git(repo,"show",candidate+":candidate.py")==data and not git(repo,"remote").strip(),"candidate commit mismatch")
    # Expected stdout stays in trusted suite, not in candidate argv.
    script=("import subprocess,sys; p=subprocess.run([sys.executable,'-I','/work/candidate.py'],"
            "input=sys.argv[1].encode(),stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=10); "
            "sys.stdout.buffer.write(p.stdout); sys.stderr.buffer.write(p.stderr); sys.exit(p.returncode)")
    cases=[{"id":"positive","argv":["/usr/bin/python3","-I","-c",script,"2 3"],"expected_stdout":"5\n","timeout_s":20},
           {"id":"negative","argv":["/usr/bin/python3","-I","-c",script,"-2 9"],"expected_stdout":"7\n","timeout_s":20}]
    suite=jbytes({"cases":cases}); suite_path=root/"trusted-suite.json"; newfile(suite_path,suite)
    settings={"isolation":{"mode":"strict"},"verification":{"commands":[],"require_report":True,"trusted_suites":{"stack-fixture":{"path":str(suite_path),"sha256":sha(suite)}}}}
    runner=SandboxRunner(settings,bundle_dir=str(root/"oracle-bundle"))
    require(runner.will_sandbox(),"isolation refused")
    # No Orchestra System/daemon/scheduler/ticket writer: only its actual
    # independent verifier and private evidence DB.
    engine=Engine(str(root/"verification.sqlite"))
    class Workspace:
        def workspace_dir(self,ticket): return str(repo)
    ticket={"id":"stack-"+r["operation"][:20]}
    verifier=Verifier(engine,lambda:settings,runner)
    try:
        ev=verifier.verify(ticket,Workspace(),candidate,base,"stage",str(root/"runs"/ticket["id"]),1,1,repo_name="stack-fixture")
        stored=verifier.get(ev["id"])
        report=ev["report"].get("trusted",{})
        results=report.get("cases",[])
        require(ev["verdict"]=="PASS" and stored["verdict"]=="PASS" and ev["candidate_sha"]==stored["candidate_sha"]==candidate and ev["tree_sha"]==stored["tree_sha"]==ts and ev["base_sha"]==stored["base_sha"]==base and ev["source_read_only"] and ev["source_unchanged"] and stored["source_read_only"] and stored["source_unchanged"] and stored["report"]==ev["report"] and report["suite_sha256"]==sha(suite) and report["oracle_sha256"]==trusted.ORACLE_DIGEST and report["verdict"]=="PASS" and len(results)==2 and [x["id"] for x in results]==["positive","negative"] and all(x["sandboxed"] is True and x["matched"] is True and x["exit"]==0 for x in results),"Orchestra trusted verification HOLD or FAIL")
    finally: engine.close()
    return {"stage":"orchestra","verdict":"PASS","orchestra":PINS["orchestra"][0],"operation":r["operation"],
        "artifact_sha256":sha(data),"candidate_content_tree":artifact_tree(data),"candidate_sha":candidate,"tree_sha":ts,
        "base_sha":base,"source_read_only":True,"source_unchanged":True,"cases":2,"failed":0,"skipped":0,
        "suite_sha256":sha(suite),"oracle_sha256":trusted.ORACLE_DIGEST,"evidence_id":ev["id"]}
def main():
    phase=sys.argv[1] if len(sys.argv)>1 else ""
    try:
        require(os.getuid()!=0 and len(sys.argv)==3 and phase in ("prepare","timon","orchestra"),"non-root explicit fixture phase required")
        os.umask(0o077)
        root=private_dir(sys.argv[2]); plan=read_json(root/"plan.json")
        require(plan["root"]==str(root) and plan["mode"] in ("observe","launch") and plan["scope"]=="PUBLIC_SYNTHETIC_FIXTURE_ONLY" and plan["publish"] is False and all(plan["pins"][k]==v[0] for k,v in PINS.items()),"wrong stage policy")
        # No provider credentials or user environment inherited by child.
        os.environ.clear(); os.environ.update(ENV); os.environ["HOME"]=str(root)
        result={"prepare":prepare,"timon":timon,"orchestra":orchestra}[phase](plan,root)
        print(json.dumps(result,separators=(",",":"))); return 0
    except Exception as exc:
        print(json.dumps({"stage":phase,"error":str(exc)[:180] if isinstance(exc,Hold) else type(exc).__name__,"retry":False}))
        return 1
if __name__=="__main__":raise SystemExit(main())
