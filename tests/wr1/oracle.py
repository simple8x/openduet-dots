"""Independent fixture oracle, executes only pinned synthetic specimen under distinct UID."""
import hashlib,json,os,subprocess,sys
from pathlib import Path
root=Path(sys.argv[2]).resolve();sys.path.insert(0,str(Path(sys.argv[1]).resolve()))
from tests.dr_reset.test_public_writer import A,BEFORE,RAW
from core.vnext_repo_decision import suite_cases
assert os.geteuid()==0
reviewer=47206
assert (root/'core/vnext_ipc.py').read_bytes()==A
# Negative control then exact candidate. No untrusted provider code, no network.
# Root owns both fixture trees; reviewer can read and execute only.
for label,path,want in [('red',Path(sys.argv[3]).resolve(),10),('green',root,18)]:
    assert (path/'core/vnext_ipc.py').read_bytes()==(A if label=='green' else BEFORE)
    results=[]
    for c in suite_cases(RAW):
        args=[sys.executable,*c['argv'][1:]];args[4]=args[4].replace("'/work'",repr(str(path)))
        p=subprocess.run(args,capture_output=True,timeout=15,user=reviewer,group=reviewer,extra_groups=[],cwd='/',env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'})
        results.append({'id':c['id'],'exit':p.returncode,'ok':p.returncode==0 and p.stdout.decode()==c['expected_stdout'],'stdout_sha256':hashlib.sha256(p.stdout).hexdigest()})
    assert sum(x['ok'] for x in results)==want,results
    print(json.dumps({'label':label,'uid':reviewer,'pass':want,'total':len(results),'cases':results}))
