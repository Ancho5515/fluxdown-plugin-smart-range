const smartRangeInstall = (function install(flux, entry, target) {
  "use strict";
  const TTL=30*86400000, ARM=15*60000, COOLDOWN=30*60000, N=16, CAP=24;
  const now=()=>Date.now();
  function bucket(kind,key){let h=2166136261;for(let i=0;i<key.length;i++)h=Math.imul(h^key.charCodeAt(i),16777619);return "sr1-"+kind+"-"+(h>>>0)%N}
  async function read(k){try{const v=JSON.parse(await flux.storage.get(k)||"{}");return v&&typeof v==="object"&&!Array.isArray(v)?v:{}}catch(_){return {}}}
  async function get(kind,key){const a=await read(bucket(kind,key));return Object.prototype.hasOwnProperty.call(a,key)?a[key]:null}
  async function put(kind,key,value){const k=bucket(kind,key),a=await read(k);if(value===null)delete a[key];else a[key]=value;
    const keys=Object.keys(a).sort((x,y)=>(a[y].at||0)-(a[x].at||0));for(const x of keys.slice(CAP))delete a[x];await flux.storage.set(k,JSON.stringify(a))}
  function inspectUrl(url) {
    const bad=reason=>({reason});
    if(typeof url!=="string"||!url)return bad("URL missing or not a string");
    if(url.length>4096)return bad("URL too long");
    if(/[\x00-\x1f\x7f\\]/.test(url))return bad("URL contains control characters or backslash");
    if(url.includes("#"))return bad("fragment present");
    const qi=url.indexOf("?");
    const base=qi<0?url:url.slice(0,qi), query=qi<0?"":url.slice(qi);
    let autoLearn=true;
    if(query.length>1){
      if(query.length>2048)return bad("query too long");
      for(const part of query.slice(1).split("&")){
        if(!part)continue;
        let key,value;
        try{
          const eq=part.indexOf("=");
          key=decodeURIComponent((eq<0?part:part.slice(0,eq)).replace(/\+/g," ")).toLowerCase();
          value=decodeURIComponent((eq<0?"":part.slice(eq+1)).replace(/\+/g," "));
        }catch(_){return bad("invalid query encoding")}
        if(!/^[a-z0-9_.-]{1,80}$/.test(key))return bad("unsupported query key syntax");
        if(/(?:token|signature|credential|secret|password|passwd|authorization|session|signed|expires|expiry|nonce|oauth|jwt|ticket|policy|security|hmac|access[_-]?key|api[_-]?key|^key$|^sig$|^auth$|^code$|^sso$|^st$|^se$|^sp$|^sv$|^sr$|^skt$|^ske$|^skoid$|^sktid$|^skv$|^key-pair-id$|^x-amz-|^x-goog-)/i.test(key))return bad("potentially signed or authenticated query");
        if(/[\x00-\x1f\x7f]/.test(value))return bad("query contains control characters");
        // Restrict automatic learning to ordinary, short, non-opaque parameters.
        if(!(/^(?:utm_[a-z0-9_]{1,40}|source|ref|referrer|from|campaign|medium|channel|version|v|arch|platform|os|download|format|lang|locale)$/.test(key)
          && /^[A-Za-z0-9 ._+-]{0,80}$/.test(value)
          && !/[A-Za-z0-9]{40,}/.test(value)))autoLearn=false;
      }
    }
    const m=/^(https?):\/\/([^/]+)(\/.*)?$/i.exec(base);
    if(!m)return bad("URL is not absolute HTTP(S)");
    const host=m[2].toLowerCase();
    if(host.includes("@"))return bad("URL contains credentials");
    if(host.includes(":"))return bad("explicit port or IPv6 excluded");
    if(!/^[a-z0-9.-]+$/.test(host)||!host.includes(".")||host.split(".").some(x=>!x||x.startsWith("-")||x.endsWith("-"))||/^\d+\.\d+\.\d+\.\d+$/.test(host))return bad("unsupported host syntax");
    const path=(m[3]||"/").replace(/ /g,"%20").replace(/%[0-9a-f]{2}/gi,x=>x.toUpperCase());
    if(path.endsWith("/"))return bad("URL has no file name");
    if(/%(?![0-9A-F]{2})/.test(path))return bad("invalid percent encoding");
    const dir=path.slice(0,path.lastIndexOf("/")+1);
    if(dir.length>240)return bad("directory too long");
    for(const segment of dir.split("/")){
      if(!segment)continue;
      let decoded;try{decoded=decodeURIComponent(segment)}catch(_){return bad("invalid directory encoding")}
      if(decoded==="."||decoded===".."||!/^[A-Za-z0-9._ -]{1,64}$/.test(decoded))return bad("unsupported directory component");
      if(/^(?:auth|oauth|token|session|login|signed|private|api)$/i.test(decoded))return bad("potentially sensitive directory");
    }
    // Never expose URL, path, query or request headers in rejection logs.
    const origin=m[1].toLowerCase()+"://"+host;
    return {scope:origin+dir,url:origin+path+query,autoLearn};
  }
  function scope(url){return inspectUrl(url).scope||null}
  function requestEligibility(ctx){
    const t=ctx.task,r=ctx.request;
    if(!t||!r)return {reason:"missing request context"};
    if(t.protocol!=="http"||t.trackPair)return {reason:"not a plain HTTP task"};
    if(String(r.method).toUpperCase()!=="GET")return {reason:"method is not GET"};
    if(r.body||r.cookies||r.ignoreTlsErrors)return {reason:"body, cookies or TLS exception present"};
    const parsed=inspectUrl(r.url);
    if(!parsed.scope)return parsed;
    if((t.sourceUrl&&inspectUrl(t.sourceUrl).url!==parsed.url)||inspectUrl(t.url).url!==parsed.url)return {reason:"resolver changed URL"};
    if(Array.isArray(r.originHeaders)&&r.originHeaders.length)return {reason:"origin-specific headers present"};
    const safe=["accept","accept-encoding","accept-language","user-agent","referer","connection","cache-control","pragma"];
    if(Object.keys(r.headers||{}).some(x=>!safe.includes(x.toLowerCase())))return {reason:"custom request headers present"};
    if(r.referrer&&/[?#]/.test(r.referrer))return {reason:"referrer contains query or fragment"};
    return parsed;
  }
  function safeRequest(ctx){return requestEligibility(ctx).scope||null}
  const PROBE_END=1023;
  function checkResponse(r) {
    if(!r||!Number.isInteger(r.status))return {kind:"transient",reason:"invalid host response",retry:false};
    const status=r.status, h=r.headers||{};
    if(status===200||status===416)return {kind:"negative",reason:"HTTP "+status};
    if(status!==206)return {kind:"transient",reason:"HTTP "+status,retry:[408,500,502,503,504].includes(status)};
    const m=/^bytes\s+0-(\d+)\/([1-9]\d*)$/i.exec(String(h["content-range"]||"").trim());
    const size=m?Number(m[2]):0;
    if(!m||Number(m[1])!==PROBE_END||!Number.isSafeInteger(size)||size<=PROBE_END)return {kind:"negative",reason:"HTTP 206 invalid Content-Range"};
    if(size<2*1024*1024)return {kind:"negative",reason:"HTTP 206 file below minimum size"};
    if(r.truncated||(h["content-length"]!==undefined&&String(h["content-length"])!==String(PROBE_END+1)))return {kind:"negative",reason:"HTTP 206 invalid response length"};
    if(h["content-encoding"]&&String(h["content-encoding"]).toLowerCase()!=="identity")return {kind:"negative",reason:"HTTP 206 unexpected content encoding"};
    if(/text\/html|application\/json/i.test(h["content-type"]||""))return {kind:"negative",reason:"HTTP 206 non-file content type"};
    return {kind:"ok",size,reason:"HTTP 206"};
  }
  function classifyFetchError(e){
    const s=String(e&&e.message||e||"");
    // Log only known categories, never the raw exception, which can contain URLs or credentials.
    const tag=/\[net:(dns|refused|connect-timeout|unreachable|reset|tls|timeout|interrupted|stalled|connect)\]/i.exec(s);
    if(tag){const k=tag[1].toLowerCase();return {kind:"transient",reason:"network "+k,retry:["reset","timeout","connect-timeout","interrupted","stalled","connect","refused","unreachable"].includes(k)}}
    if(/non-routable|blocked:|private network|SSRF/i.test(s))return {kind:"transient",reason:"host network guard",retry:false};
    if(/certificate|TLS|SSL/i.test(s))return {kind:"transient",reason:"TLS or certificate",retry:false};
    if(/proxy|tunnel|SOCKS/i.test(s))return {kind:"transient",reason:"proxy or tunnel",retry:false};
    if(/reset|10054|ECONNRESET|连接重置|远程主机强迫关闭/i.test(s))return {kind:"transient",reason:"connection reset",retry:true};
    if(/timeout|timed out|超时/i.test(s))return {kind:"transient",reason:"network timeout",retry:true};
    if(/dns|lookup|resolve host|域名解析/i.test(s))return {kind:"transient",reason:"DNS lookup",retry:false};
    if(/读取响应体失败|unexpected EOF|connection closed/i.test(s))return {kind:"transient",reason:"response body interrupted",retry:true};
    if(/URL 非法|HTTP method 非法|invalid url/i.test(s))return {kind:"transient",reason:"invalid request URL or method",retry:false};
    if(/fetch 失败|error sending request/i.test(s))return {kind:"transient",reason:"host fetch failed (unclassified)",retry:false};
    return {kind:"transient",reason:"unclassified host exception",retry:false};
  }
  async function probe(ctx,allowRetry){
    const headers={Range:"bytes=0-"+PROBE_END,"Accept-Encoding":"identity"};
    if(ctx.request.userAgent)headers["User-Agent"]=ctx.request.userAgent;
    // Match benign request headers, but never forward credentials or signed referrers.
    for(const k of Object.keys(ctx.request.headers||{})){
      if(/^(accept|accept-language|user-agent)$/i.test(k)&&typeof ctx.request.headers[k]==="string"){
        const key=Object.keys(headers).find(x=>x.toLowerCase()===k.toLowerCase())||k;
        headers[key]=ctx.request.headers[k];
      }
    }
    const url=inspectUrl(ctx.request.url).url;
    const began=now();
    for(let attempt=1;attempt<=2;attempt++){
      let verdict;
      try{verdict=checkResponse(await flux.fetch({url,method:"GET",headers}));}
      catch(e){verdict=classifyFetchError(e);}
      flux.logger.info("Smart Range: probe attempt "+attempt+" result="+verdict.reason+" elapsed="+(now()-began)+"ms");
      if(verdict.kind!=="transient"||!verdict.retry||!allowRetry||attempt===2||now()-began>11000)return verdict;
    }
  }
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
      if(a.learned!==false)await penalize(a.scope,bad?"negative":"transient");
      flux.logger.info("Smart Range: download failed; native strategy on retry");
      return null;
    }
    if(ctx.stage!=="prepare")return null;
    const a=await get("task",t.id),manual=a&&a.mode==="armed"&&now()-a.at<ARM;
    const eligibilityResult=requestEligibility(ctx),key=eligibilityResult.scope;
    if(!key||(manual&&a.scope!==key)){if(manual){await put("task",t.id,null);reject("prepare: "+(eligibilityResult.reason||"scope changed"))}return null}
    if(ctx.connections&&(ctx.connections.segments===1||ctx.connections.maxConnections===1||ctx.connections.autoMaxConnections===1)){if(manual){await put("task",t.id,null);reject("prepare: connection limit is one")}return null}
    // Do not bypass native validation on ordinary resume or subsequent prepares.
    if(t.isResume&&!manual)return null;
    if(a&&a.mode==="applied")return null;
    const rule=await get("rule",key);
    if(manual&&a.partialBytes>0&&a.restartAllowed!==true){await put("task",t.id,null);reject("partial progress restart not authorized");return null}
    if(!manual&&(!eligibilityResult.autoLearn||!rule||now()-rule.at>TTL||rule.until>now()))return null;
    if(manual)await put("task",t.id,null);
    flux.logger.info("Smart Range: sending Range probe");
    const verdict=await probe(ctx,Boolean(manual&&eligibilityResult.autoLearn));
    if(verdict.kind!=="ok"){
      if(eligibilityResult.autoLearn)await penalize(key,verdict.kind);
      flux.logger.info("Smart Range: probe "+verdict.kind+"; native strategy retained");
      return null;
    }
    if(manual&&a.partialBytes>0&&a.expectedTotal>0&&a.expectedTotal!==verdict.size){
      flux.logger.info("Smart Range: remote file size differs from checkpoint; native strategy retained");
      return null;
    }
    if(eligibilityResult.autoLearn)await put("rule",key,{at:now(),failures:0,until:0});
    await put("task",t.id,{mode:"applied",scope:key,at:now(),learned:eligibilityResult.autoLearn});
    flux.logger.info("Smart Range: verified 206; multi-segment eligible"+(eligibilityResult.autoLearn?"":"; manual only (unknown query parameters)")+(manual&&a.partialBytes>0?"; native replan may restart from zero":""));
    return {ephemeral:true,rangeSupported:true,totalBytes:verdict.size};
  }
  function reject(reason) {
    flux.logger.info("Smart Range: rejected: "+reason);
    return false;
  }
  function eligibility(t) {
    if(!t)return "task not found";
    const parsed=inspectUrl(t.url);
    if(!parsed.scope)return "URL excluded: "+parsed.reason;
    if(![0,1,2,4,5].includes(t.status))return "task status "+String(t.status)+" is not eligible";
    if(typeof t.downloadedBytes!=="number"||!Number.isSafeInteger(t.downloadedBytes)||t.downloadedBytes<0)return "downloadedBytes missing or invalid";
    if(t.requestMethod&&String(t.requestMethod).toUpperCase()!=="GET")return "method is not GET";
    if(t.ignoreTlsErrors)return "TLS exception present";
    if(t.totalBytes>0&&t.downloadedBytes>=t.totalBytes)return "no remaining data";
    return "";
  }
  async function arm(id) {
    const t=await flux.tasks.get(id);
    let reason=eligibility(t);
    if(reason)return reject(reason);
    const original=inspectUrl(t.url),key=original.scope;
    // Pending tasks (including Download Later) have no running transfer to pause.
    const running=[1,5].includes(t.status);
    if(running)await flux.tasks.pause(id);
    const fresh=await flux.tasks.get(id);
    reason=eligibility(fresh);
    if(!reason&&![0,2,4].includes(fresh.status))reason="pause not settled; status "+String(fresh.status);
    if(!reason&&inspectUrl(fresh.url).url!==original.url)reason="task URL changed";
    if(reason){
      if(running&&fresh&&fresh.status===2)await flux.tasks.resume(id);
      return reject(reason);
    }
    await put("task",id,{mode:"armed",scope:key,at:now(),restartAllowed:true,partialBytes:fresh.downloadedBytes,expectedTotal:Number.isSafeInteger(fresh.totalBytes)&&fresh.totalBytes>0?fresh.totalBytes:0});
    flux.logger.info("Smart Range: manual probe armed; status="+fresh.status+" bytes="+fresh.downloadedBytes+(fresh.downloadedBytes>0?"; native replan authorized (may restart from zero)":""));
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
      async event(state,ev){if(ev.type!=="press")return;const k=typeof ev.node==="string"?ev.node.split("/").pop():ev.key;if(typeof k==="string"&&k.startsWith("del-")){const r=state.rules[Number(k.slice(4))];if(r)await put("rule",r.key,null)}state.rules=await rules()}
    });
    flux.ui.view("detail",{
      init(){return {}},
      render(state,ctx){const zh=String(ctx.locale||"").startsWith("zh");return h("stack",{gap:"sm",padding:"md"},
        h("text",{text:zh?"可在下载中或暂停时尝试。已有进度可能从零重下；探测失败回到原生策略。签名或鉴权链接保持原策略；未知参数仅手动尝试（请确认链接可重复请求）。":"Try while downloading or paused. Existing progress may restart from zero; failed probes retain native strategy. Signed/authenticated links retain native behavior. Unknown query parameters are manual-only; confirm the URL is reusable."}),
        h("button",{key:"try",text:zh?"尝试多线程（可能从零重下）":"Try multi-connection (may restart)",variant:"primary"}),
        h("button",{key:"forget",text:zh?"移除此目录规则":"Forget directory rule"}))},
      async event(state,ev,ctx){if(ev.type==="press"&&ctx.taskId){const k=typeof ev.node==="string"?ev.node.split("/").pop():ev.key;if(k==="try")await command([ctx.taskId],arm);else if(k==="forget")await command([ctx.taskId],forget)}}
    });
  }
  if(entry==="main")main();else if(entry==="intercept")target.intercept=intercept;
  return {scope,inspectUrl,safeRequest,checkResponse,classifyFetchError,intercept,arm,forget,rules,get,put};
});
globalThis.intercept = async function (ctx) {
  const target = {};
  smartRangeInstall(flux, "intercept", target);
  return target.intercept(ctx);
};
