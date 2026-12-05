import { createLocalStoreGuard, parseStoredData } from '../candidate-sync/local-store.mjs';
import { DEFAULTS } from '../candidate-sync/sync-core.mjs';
const KEY='enoch-cc-data';
const synthetic={...structuredClone(DEFAULTS),tasks:[{id:'synthetic-task-001',title:'Synthetic E2E task'}]};
if(localStorage.getItem(KEY)===null) localStorage.setItem(KEY,JSON.stringify(synthetic));
const guard=createLocalStoreGuard({storage:localStorage,key:KEY,locks:navigator.locks,onBlocked:()=>{}});
function current(){return parseStoredData(localStorage.getItem(KEY),DEFAULTS).data;}
function render(){document.querySelector('#local-json').textContent=JSON.stringify(current());}
window.commandCenterData={
 get:current, isBlocked:()=>Boolean(guard.blocked), captureLocalVersion:()=>guard.capture(),
 withLocalGuard:(version,fn)=>guard.withExclusive(version,api=>fn({assertUnchanged:api.assertUnchanged,replace:data=>{api.write(data);render();}}))
};
await import('../candidate-sync/cloud-sync.js');
render();
document.querySelector('#edit-local').addEventListener('click',async()=>{
 const data=current(); data.tasks[0].title += ' | local edit';
 await guard.save(data); render(); window.commandCenterCloudChanged(data);
});
