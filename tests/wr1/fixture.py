"""Deterministic, pinned AIOS public-writer specimen for WR1; never real provider."""
import os
from pathlib import Path
import sys
import json

AIOS=Path(sys.argv[1]).resolve()
sys.path.insert(0,str(AIOS))
from tests.dr_reset.test_public_writer import BEFORE, A
from tests.dr_reset.test_repo_review import git,commit

# B30 creates precisely these files with its own commit helper. Keeping Git dates
# fixed makes the independently created review plan refer to the same Git object.
os.environ['GIT_AUTHOR_DATE']=os.environ['GIT_COMMITTER_DATE']='2026-01-01T00:00:00Z'
repo=Path(sys.argv[2]);repo.mkdir()
git(repo,'init','-q');p=repo/'core/vnext_ipc.py';p.parent.mkdir();p.write_bytes(BEFORE);(repo/'keep.txt').write_text('stable')
base=commit(repo);tree=git(repo,'rev-parse','HEAD^{tree}')
start=0
while BEFORE[start]==A[start]:start+=1
end=0
while BEFORE[-1-end]==A[-1-end]:end+=1
old=BEFORE[start:len(BEFORE)-end].decode();new=A[start:len(A)-end].decode()
assert BEFORE.replace(old.encode(),new.encode(),1)==A
import hashlib
print(json.dumps({'base':base,'tree':tree,'candidate_sha256':hashlib.sha256(A).hexdigest(),
 'contract':{'kind':'fixture-patch','title':'WR1 B13 Unicode fixture','file':'core/vnext_ipc.py','find':old,'replace':new,'expect':'invalid Unicode'}}))
