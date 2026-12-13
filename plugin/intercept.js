const smartRangeInstall = (function install(flux, entry, target) {
  "use strict";
  const TTL=30*86400000, ARM=15*60000, COOLDOWN=30*60000, N=16, CAP=24;
  const now=()=>Date.now();
  function bucket(kind,key){let h=2166136261;for(let i=0;i<key.length;i++)h=Math.imul(h^key.charCodeAt(i),16777619);return "sr1-"+kind+"-"+(h>>>0)%N}
  async function read(k){try{const v=JSON.parse(await flux.storage.get(k)||"{}");return v&&typeof v==="object"&&!Array.isArray(v)?v:{}}catch(_){return {}}}
  async function get(kind,key){const a=await read(bucket(kind,key));return Object.prototype.hasOwnProperty.call(a,key)?a[key]:null}
  async function put(kind,key,value){const k=bucket(kind,key),a=await read(k);if(value===null)delete a[key];else a[key]=value;
    const keys=Object.keys(a).sort((x,y)=>(a[y].at||0)-(a[x].at||0));for(const x of keys.slice(CAP))delete a[x];await flux.storage.set(k,JSON.stringify(a))}
  function scope(url) {
    // Exclude query strings, fragments, credentials, ports and unusual/opaque directories.
    if(typeof url!=="string"||url.length>4096||/[?#\\\s]/.test(url))return null;
    const m=/^(https?):\/\/([a-z0-9.-]+)(\/[^?#]*)?$/i.exec(url);
    if(!m||!m[2].includes(".")||m[2].split(".").some(x=>!x||x.startsWith("-")||x.endsWith("-"))||/^\d+\.\d+\.\d+\.\d+$/.test(m[2]))return null;
    const path=m[3]||"/", dir=path.slice(0,path.lastIndexOf("/")+1);
    if(path.endsWith("/")||dir.length>180||dir.split("/").some(x=>x==="."||x===".."||(x&&!/^[A-Za-z0-9._-]{1,32}$/.test(x)))||/(?:^|\/)(?:auth|oauth|token|session|login|signed|private|api)(?:\/|$)/i.test(dir))return null;
    return m[1].toLowerCase()+"://"+m[2].toLowerCase()+dir;
  }
  function safeRequest(ctx) {
    const t=ctx.task,r=ctx.request;
    if(!t||!r||t.protocol!=="http"||t.trackPair||String(r.method).toUpperCase()!=="GET"||r.body||r.cookies||r.ignoreTlsErrors)return null;
    if((t.sourceUrl&&t.sourceUrl!==r.url)||t.url!==r.url)return null;
    if(Array.isArray(r.originHeaders)&&r.originHeaders.length)return null;
    const safe=["accept","accept-encoding","accept-language","user-agent","referer","connection","cache-control","pragma"];
    if(Object.keys(r.headers||{}).some(x=>!safe.includes(x.toLowerCase())))return null;
    if(r.referrer&&/[?#]/.test(r.referrer))return null;
    return scope(r.url);
  }
  function checkResponse(r) {
    if(!r||typeof r.status!=="number")return {kind:"transient"};
    if(r.status===200||r.status===416)return {kind:"negative"};
    if(r.status!==206)return {kind:"transient"};
    const h=r.headers||{}, m=/^bytes\s+0-0\/([1-9]\d*)$/i.exec(String(h["content-range"]||"").trim());
    const size=m?Number(m[1]):0;
    if(!Number.isSafeInteger(size)||size<2*1024*1024||r.truncated||(h["content-length"]!==undefined&&String(h["content-length"])!=="1")||(h["content-encoding"]&&String(h["content-encoding"]).toLowerCase()!=="identity")||/text\/html|application\/json/i.test(h["content-type"]||""))return {kind:"negative"};
    return {kind:"ok",size};
  }
  async function probe(ctx){try{const headers={Range:"bytes=0-0","Accept-Encoding":"identity"};if(ctx.request.userAgent)headers["User-Agent"]=ctx.request.userAgent;const a=await flux.fetch({url:ctx.request.url,method:"GET",headers});return checkResponse(a)}catch(_){return {kind:"transient"}}}
  async function penalize(key,kind){const r=await get("rule",key);if(!r)return;
    if(kind==="negative"||(r.failures||0)>=2)await put("rule",key,null);
    else await put("rule",key,{at:r.at,failures:(r.failures||0)+1,until:now()+COOLDOWN});
  }
  async function intercept(ctx){
    const t=ctx.task;if(!t||!t.id||t.protocol!=="http")return null;
    if(ctx.stage==="finalize"){await put("task",t.id,null);return null}
    if(ctx.stage==="failed"){
      const a=await get("task",t.id);if(!a||a.mode!=="applied"||now()-a.at>TTL)return null;
      await put("task",t.id,null);
      const bad=ctx.httpStatus===416||/content.range|range.*(?:invalid|mismatch|ignored|not satisfiable)|expected.*206/i.test(String(ctx.errorMessage||""));
      await penalize(a.scope,bad?"negative":"transient");
      flux.logger.info("Smart Range: download failed; native strategy on retry");
      return null;
    }
    if(ctx.stage!=="prepare")return null;
    const a=await get("task",t.id),manual=a&&a.mode==="armed"&&now()-a.at<ARM;
    const key=safeRequest(ctx);
    if(!key||(manual&&a.scope!==key)){if(manual){await put("task",t.id,null);reject("prepare: request not eligible (method, credentials, URL, headers, TLS or scope)")}return null}
    if(ctx.connections&&(ctx.connections.segments===1||ctx.connections.maxConnections===1||ctx.connections.autoMaxConnections===1)){if(manual){await put("task",t.id,null);reject("prepare: connection limit is one")}return null}
    // Do not bypass native validation on ordinary resume or subsequent prepares.
    if(t.isResume&&!manual)return null;
    if(a&&a.mode==="applied")return null;
    const rule=await get("rule",key);
    if(!manual&&(!rule||now()-rule.at>TTL||rule.until>now()))return null;
    if(manual)await put("task",t.id,null);
    flux.logger.info("Smart Range: sending Range probe");
    const verdict=await probe(ctx);
    if(verdict.kind!=="ok"){
      await penalize(key,verdict.kind);
      flux.logger.info("Smart Range: probe "+verdict.kind+"; native strategy retained");
      return null;
    }
    await put("rule",key,{at:now(),failures:0,until:0});
    await put("task",t.id,{mode:"applied",scope:key,at:now()});
    flux.logger.info("Smart Range: verified 206; multi-segment eligible");
    return {ephemeral:true,rangeSupported:true,totalBytes:verdict.size};
  }
  function reject(reason) {
    flux.logger.info("Smart Range: rejected: "+reason);
    return false;
  }
  function eligibility(t) {
    if(!t)return "task not found";
    if(!scope(t.url))return "URL excluded (not a plain public HTTP(S) file, query/fragment, port or unsupported path)";
    if(![0,1,2,4,5].includes(t.status))return "task status "+String(t.status)+" is not eligible";
    if(typeof t.downloadedBytes!=="number"||!Number.isSafeInteger(t.downloadedBytes))return "downloadedBytes missing or invalid";
    if(t.downloadedBytes!==0)return "already downloaded "+t.downloadedBytes+" bytes";
    return "";
  }
  async function arm(id) {
    const t=await flux.tasks.get(id);
    let reason=eligibility(t);
    if(reason)return reject(reason);
    const key=scope(t.url);
    // Pending tasks (including Download Later) have no running transfer to pause.
    const running=[1,5].includes(t.status);
    if(running)await flux.tasks.pause(id);
    const fresh=await flux.tasks.get(id);
    reason=eligibility(fresh);
    if(!reason&&![0,2,4].includes(fresh.status))reason="pause not settled; status "+String(fresh.status);
    if(!reason&&scope(fresh.url)!==key)reason="task URL scope changed";
    if(reason){
      if(running&&fresh&&fresh.status===2)await flux.tasks.resume(id);
      return reject(reason);
    }
    await put("task",id,{mode:"armed",scope:key,at:now()});
    flux.logger.info("Smart Range: manual probe armed; status="+fresh.status+" bytes="+fresh.downloadedBytes);
    try{await flux.tasks.resume(id)}catch(e){await put("task",id,null);throw e}
    return true;
  }
  async function rules(){let out=[];for(let i=0;i<N;i++){const a=await read("sr1-rule-"+i);for(const k of Object.keys(a)){const r=a[k];if(r&&now()-r.at<=TTL)out.push({key:k,...r})}}return out.sort((a,b)=>b.at-a.at)}
  async function forget(id){const t=await flux.tasks.get(id),key=t&&scope(t.url);if(!key)return false;await put("rule",key,null);await put("task",id,null);return true}
  function main(){
    async function command(ids,fn){let n=0;flux.logger.info("Smart Range: command received "+(Array.isArray(ids)?ids.length:0)+" task(s)");for(const id of (ids||[]).slice(0,20)){try{if(await fn(id))n++}catch(_){flux.logger.warn("Smart Range: task command failed (host API or storage)")}}
      flux.ui.toast(n?"info":"warning",n?"Smart Range: "+n+" task(s) scheduled/updated. See task log.":"Smart Range: no eligible task. See daemon log for the exact rejection reason.");
    }
    flux.commands.register("try-range",({taskIds})=>command(taskIds,arm));
    flux.commands.register("forget-range",({taskIds})=>command(taskIds,forget));
    const h=flux.ui.h;
    flux.ui.view("rules",{
      async init(){return {rules:await rules()}},
      render(state,ctx){const zh=String(ctx.locale||"").startsWith("zh");return h("stack",{gap:"sm",padding:"md"},
        h("heading",{text:zh?"智能分段 · 学习规则":"Smart Range · learned rules",level:2}),
        h("text",{text:zh?"每次下载均重新验证；不保存完整 URL 或凭据。规则 30 天过期。":"Each new file is rechecked; no full URL or credentials stored. Rules expire after 30 days."}),
        h("button",{key:"refresh",text:zh?"刷新":"Refresh"}),
        ...state.rules.slice(0,80).map((r,i)=>h("stack",{key:"r"+i,direction:"row",gap:"sm"},h("text",{text:r.key+(r.until>now()?" (cooldown)":"")}),h("button",{key:"del-"+i,text:zh?"移除":"Forget"}))),
        h("text",{text:state.rules.length+" "+(zh?"条规则":"rules")})
      )},
      async event(state,ev){if(ev.type!=="press")return;const k=ev.key;if(typeof k==="string"&&k.startsWith("del-")){const r=state.rules[Number(k.slice(4))];if(r)await put("rule",r.key,null)}state.rules=await rules()}
    });
    flux.ui.view("detail",{
      init(){return {}},
      render(state,ctx){const zh=String(ctx.locale||"").startsWith("zh");return h("stack",{gap:"sm",padding:"md"},
        h("text",{text:zh?"仅在未下载任何字节时尝试；不删除文件。带查询参数或凭据的链接保持原策略。":"Try only before any bytes are downloaded; no files deleted. Signed/query/authenticated links retain native behavior."}),
        h("button",{key:"try",text:zh?"尝试多线程并学习":"Try multi-connection and learn",variant:"primary"}),
        h("button",{key:"forget",text:zh?"移除此目录规则":"Forget directory rule"}))},
      async event(state,ev,ctx){if(ev.type==="press"&&ctx.taskId){if(ev.key==="try")await command([ctx.taskId],arm);else if(ev.key==="forget")await command([ctx.taskId],forget)}}
    });
  }
  if(entry==="main")main();else if(entry==="intercept")target.intercept=intercept;
  return {scope,safeRequest,checkResponse,intercept,arm,forget,rules,get,put};
});
globalThis.intercept = async function (ctx) {
  const target = {};
  smartRangeInstall(flux, "intercept", target);
  return target.intercept(ctx);
};
