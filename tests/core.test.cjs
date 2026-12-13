const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const src=fs.readFileSync(require('node:path').join(__dirname,'../src/smart-range.js'),'utf8');
const install=vm.runInNewContext('('+src+')');
const url='https://desktop.docker.com/win/main/amd64/file.exe';
function fixture(){
 const store=new Map();let count=0,reply={status:206,headers:{'content-range':'bytes 0-1023/605010864','content-length':'1024'}};
 const flux={storage:{get:async k=>store.get(k)||null,set:async(k,v)=>store.set(k,v)},fetch:async()=>{count++;if(reply instanceof Error)throw reply;return reply},logger:{info(){},warn(){}},tasks:{get:async()=>({url,status:2,downloadedBytes:0}),resume:async()=>{}}};
 const core=install(flux,'test',{});
 const ctx=(id,over={})=>({stage:'prepare',task:{id,url,sourceUrl:url,protocol:'http',isResume:false},request:{url,method:'GET',headers:{},cookies:'',body:null},connections:{segments:0,maxConnections:0,autoMaxConnections:16},...over});
 return {core,ctx,setReply:r=>{reply=r},count:()=>count,flux};
}
test('unknown site never probed; manual consent learns; next file rechecks',async()=>{
 const f=fixture();assert.equal(await f.core.intercept(f.ctx('a')),null);assert.equal(f.count(),0);
 assert.equal(await f.core.arm('a'),true);const p=await f.core.intercept(f.ctx('a'));assert.equal(p.totalBytes,605010864);assert.equal(p.rangeSupported,true);assert.equal(p.ephemeral,true);
 assert.ok(await f.core.intercept(f.ctx('b')));assert.equal(f.count(),2);
});
test('query, authentication, explicit one connection and normal resume are excluded',async()=>{
 const f=fixture();await f.core.arm('a');await f.core.intercept(f.ctx('a'));
 assert.equal(f.core.scope(url+'?token=x'),null);const c=f.ctx('b');
 assert.equal(await f.core.intercept({...c,request:{...c.request,cookies:'secret'}}),null);
 assert.equal(await f.core.intercept({...c,connections:{segments:1}}),null);
 assert.equal(await f.core.intercept({...c,task:{...c.task,isResume:true}}),null);
 assert.equal(f.count(),1);
});
test('transient failure cools down; negative removes rule',async()=>{
 const f=fixture();await f.core.arm('a');await f.core.intercept(f.ctx('a'));
 f.setReply(new Error('reset'));assert.equal(await f.core.intercept(f.ctx('b')),null);assert.equal((await f.core.rules())[0].failures,1);
 await f.core.arm('c');f.setReply({status:200,headers:{}});assert.equal(await f.core.intercept(f.ctx('c')),null);assert.equal((await f.core.rules()).length,0);
});
test('malformed responses and invalid progress are rejected',async()=>{
 const f=fixture();assert.equal(f.core.checkResponse({status:206,headers:{'content-range':'bytes 1-1/9000000'}}).kind,'negative');
 const core=install({...f.flux,tasks:{get:async()=>({url,status:2,downloadedBytes:-1})}},'test',{});assert.equal(await core.arm('p'),false);
});
test('failed stage removes rule on 416',async()=>{
 const f=fixture();await f.core.arm('a');await f.core.intercept(f.ctx('a'));
 await f.core.intercept({...f.ctx('a'),stage:'failed',httpStatus:416});assert.equal((await f.core.rules()).length,0);
});

test('generated interceptor evaluates without flux or console, then uses injected host at invocation',async()=>{
 const path=require('node:path').join(__dirname,'../plugin/intercept.js');
 const script=fs.readFileSync(path,'utf8');
 const sandbox=vm.createContext({console:undefined});
 vm.runInContext(script,sandbox);
 assert.equal(typeof sandbox.intercept,'function');
 const f=fixture();
 sandbox.flux=f.flux;
 assert.equal(await sandbox.intercept(f.ctx('unknown')),null);
 assert.equal(f.count(),0);
 await f.core.arm('manual');
 const p=await sandbox.intercept(f.ctx('manual'));
 assert.equal(p.rangeSupported,true);
 assert.equal(p.totalBytes,605010864);
});
test('generated main registers two commands and two views with runtime host',()=>{
 const commands=[],views=[];
 const flux={commands:{register:id=>commands.push(id)},ui:{h(){},view:id=>views.push(id)}};
 vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../plugin/main.js'),'utf8'),{flux});
 assert.deepEqual(commands,['try-range','forget-range']);
 assert.deepEqual(views,['rules','detail']);
});

test('pending zero-byte tasks are armed without pause',async()=>{
 const f=fixture();let resumed=false;const logs=[];
 const core=install({...f.flux,logger:{info:x=>logs.push(x),warn(){}},tasks:{get:async()=>({url,status:0,downloadedBytes:0}),pause:async()=>{throw Error('unexpected pause')},resume:async()=>{resumed=true}}},'test',{});
 assert.equal(await core.arm('pending'),true);assert.equal(resumed,true);assert.ok(logs.some(x=>x.includes('manual probe armed')));
});
test('paused partial task explicitly authorizes native replan',async()=>{
 const f=fixture(),logs=[];let resumed=0;
 const core=install({...f.flux,logger:{info:x=>logs.push(x),warn(){}},tasks:{get:async()=>({url,status:2,downloadedBytes:123,totalBytes:605010864}),resume:async()=>{resumed++}}},'test',{});
 assert.equal(await core.arm('partial'),true);assert.equal(resumed,1);assert.ok(logs.some(x=>x.includes('may restart from zero')));
 const c=f.ctx('partial');const patch=await core.intercept({...c,task:{...c.task,isResume:true}});assert.equal(patch.rangeSupported,true);
});

test('real Docker Desktop link: encoded and decoded file name normalize identically',async()=>{
 const f=fixture();const encoded='https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe';const decoded='https://desktop.docker.com/win/main/amd64/Docker Desktop Installer.exe';
 const key='https://desktop.docker.com/win/main/amd64/';
 assert.equal(f.core.scope(encoded),key);assert.equal(f.core.scope(decoded),key);assert.equal(f.core.inspectUrl(decoded).url,encoded);
 let requests=[];const core=install({...f.flux,fetch:async opts=>{requests.push(opts);return {status:206,headers:{'content-range':'bytes 0-1023/605010864','content-length':'1024'}}},tasks:{get:async()=>({url:decoded,status:2,downloadedBytes:0}),resume:async()=>{}}},'test',{});
 assert.equal(await core.arm('docker'),true);const c=f.ctx('docker');const patch=await core.intercept({...c,task:{...c.task,url:encoded,sourceUrl:decoded,isResume:true},request:{...c.request,url:encoded}});assert.equal(patch.totalBytes,605010864);assert.equal(requests[0].url,encoded);
});
test('URL diagnostics retain credential and query protections without exposing values',()=>{
 const f=fixture();assert.equal(f.core.inspectUrl(url+'?secret=abc').reason,'potentially signed or authenticated query');
 assert.equal(f.core.inspectUrl('https://user:pass@example.com/a.exe').reason,'URL contains credentials');
 assert.equal(f.core.inspectUrl('https://example.com/%2e%2e/a.exe').reason,'unsupported directory component');
 assert.equal(f.core.scope('https://example.com/My%20Files/a.exe'),'https://example.com/My%20Files/');
});

test('tracking and ordinary public download queries allow learning without stripping parameters',async()=>{
 const f=fixture();const q=url+'?utm_source=docker&utm_medium=webreferral&version=4.0&arch=amd64';
 let requested=[];const core=install({...f.flux,fetch:async opts=>{requested.push(opts.url);return {status:206,headers:{'content-range':'bytes 0-1023/605010864','content-length':'1024'}}},tasks:{get:async()=>({url:q,status:2,downloadedBytes:0}),resume:async()=>{}}},'test',{});
 const c=id=>{const a=f.ctx(id);return {...a,task:{...a.task,url:q,sourceUrl:q},request:{...a.request,url:q}}};
 assert.equal(core.inspectUrl(q).autoLearn,true);assert.equal(await core.arm('tracking'),true);assert.ok(await core.intercept(c('tracking')));
 assert.equal(requested[0],q);assert.equal((await core.rules()).length,1);assert.ok(await core.intercept(c('next')));assert.equal(requested.length,2);
});
test('unknown query permits manual opt-in only and does not learn',async()=>{
 const f=fixture();const q=url+'?custom_id=123';let calls=0;
 const core=install({...f.flux,fetch:async()=>{calls++;return {status:206,headers:{'content-range':'bytes 0-1023/605010864'}}},tasks:{get:async()=>({url:q,status:2,downloadedBytes:0}),resume:async()=>{}}},'test',{});
 const c=id=>{const a=f.ctx(id);return {...a,task:{...a.task,url:q,sourceUrl:q},request:{...a.request,url:q}}};
 assert.equal(core.inspectUrl(q).autoLearn,false);assert.equal(await core.arm('manual-query'),true);assert.ok(await core.intercept(c('manual-query')));
 assert.equal((await core.rules()).length,0);assert.equal(await core.intercept(c('later-query')),null);assert.equal(calls,1);
});
test('signed query variants remain excluded including encoded keys and mixed tracking parameters',()=>{
 const f=fixture();
 for(const q of ['X-Amz-Signature=abc','utm_source=docker&token=abc','%74oken=abc','sig=abc','X-Goog-Credential=abc','se=2026','key-pair-id=abc','Expires=123','secret=abc']){
 assert.equal(f.core.scope(url+'?'+q),null,q);
 }
});

test('probe uses the same 1024 byte range as the successful Docker curl check, retries one reset for a manual reusable URL',async()=>{
 const f=fixture(),logs=[],requests=[];
 const core=install({...f.flux,logger:{info:x=>logs.push(x),warn(){}},fetch:async opts=>{requests.push(opts);if(requests.length===1)throw Error('fetch failed https://example.com/?token=secret [net:reset]');return {status:206,headers:{'content-range':'bytes 0-1023/605010864','content-length':'1024'}}}},'test',{});
 await core.arm('retry');const p=await core.intercept(f.ctx('retry'));
 assert.equal(p.totalBytes,605010864);assert.equal(requests.length,2);assert.equal(requests[0].headers.Range,'bytes=0-1023');
 assert.ok(logs.some(x=>x.includes('network reset')));assert.ok(logs.every(x=>!x.includes('token=secret')));
});
test('403 and 429 are diagnosed without retrying or learning',async()=>{
 for(const status of [403,429]){
 const f=fixture(),logs=[],calls=[];
 const core=install({...f.flux,logger:{info:x=>logs.push(x),warn(){}},fetch:async opts=>{calls.push(opts);return {status,headers:{}}}},'test',{});
 await core.arm('blocked');assert.equal(await core.intercept(f.ctx('blocked')),null);assert.equal(calls.length,1);assert.ok(logs.some(x=>x.includes('HTTP '+status)));assert.equal((await core.rules()).length,0);
 }
});
test('network guard and TLS failures never retry',()=>{
 const f=fixture();assert.equal(f.core.classifyFetchError(Error('blocked: non-routable redirect target')).retry,false);
 assert.equal(f.core.classifyFetchError(Error('fetch failed [net:tls]')).reason,'network tls');
 assert.equal(f.core.classifyFetchError(Error('fetch failed [net:tls]')).retry,false);
});

test('running partial task pauses before arming and resumes once',async()=>{
 const f=fixture(),ops=[];let status=1,bytes=1000;
 const core=install({...f.flux,tasks:{get:async()=>({url,status,downloadedBytes:bytes,totalBytes:605010864}),pause:async()=>{ops.push('pause');status=2;bytes=2000},resume:async()=>{ops.push('resume')}}},'test',{});
 assert.equal(await core.arm('active'),true);assert.deepEqual(ops,['pause','resume']);
 const a=await core.get('task','active');assert.equal(a.partialBytes,2000);assert.equal(a.restartAllowed,true);
 const c=f.ctx('active');assert.ok(await core.intercept({...c,task:{...c.task,isResume:true}}));
});
test('partial failed probe leaves native path untouched',async()=>{
 const f=fixture();f.setReply({status:403,headers:{}});
 const core=install({...f.flux,tasks:{get:async()=>({url,status:2,downloadedBytes:123,totalBytes:605010864}),resume:async()=>{}}},'test',{});
 await core.arm('partial-failure');const c=f.ctx('partial-failure');
 assert.equal(await core.intercept({...c,task:{...c.task,isResume:true}}),null);assert.equal((await core.rules()).length,0);
});
test('partial probe size mismatch does not override native resume',async()=>{
 const f=fixture();const core=install({...f.flux,tasks:{get:async()=>({url,status:2,downloadedBytes:123,totalBytes:605010865}),resume:async()=>{}}},'test',{});
 await core.arm('changed');const c=f.ctx('changed');assert.equal(await core.intercept({...c,task:{...c.task,isResume:true}}),null);
});
test('learned rule does not automatically authorize a resumed partial transfer',async()=>{
 const f=fixture();await f.core.arm('learn');await f.core.intercept(f.ctx('learn'));const c=f.ctx('resume');assert.equal(await f.core.intercept({...c,task:{...c.task,isResume:true}}),null);assert.equal(f.count(),1);
});
test('pause race and completed task are rejected without applying a patch',async()=>{
 const f=fixture();let status=1,resumes=0;const core=install({...f.flux,tasks:{get:async()=>({url,status,downloadedBytes:123,totalBytes:605010864}),pause:async()=>{status=3},resume:async()=>{resumes++}}},'test',{});
 assert.equal(await core.arm('race'),false);assert.equal(resumes,0);assert.equal(await core.get('task','race'),null);
});

test('manifest command and view titles meet FluxDown 40-character installation limit',()=>{
 const m=JSON.parse(fs.readFileSync(require('node:path').join(__dirname,'../plugin/manifest.json'),'utf8'));
 for(const kind of ['commands','views','pageScripts'])for(const x of m.contributes[kind]||[]){
  assert.ok(typeof x.title==='string'&&[...x.title].length>=1&&[...x.title].length<=40,kind+'/'+x.id+' exceeds host title limit');
 }
 assert.ok(m.contributes.commands.find(x=>x.id==='try-range').title.includes('可能重下'));
 assert.ok(m.contributes.commands.find(x=>x.id==='try-range').title.includes('may restart'));
});
