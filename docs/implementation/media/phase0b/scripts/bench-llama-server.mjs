// Phase 0B llama.cpp llama-server HTTP input_audio benchmark (localhost only, random port). 
// Usage: node bench-llama-server.mjs <out.json> <exe> <model> <mmproj> <audio.wav> [extra args...]
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
const execFileP = promisify(execFile);
const [outFile, exe, model, mmproj, audioFile, ...extra] = process.argv.slice(2);
if (!outFile || !exe || !model || !mmproj || !audioFile) { console.error('usage: bench-llama-server.mjs <out.json> <exe> <model> <mmproj> <audio.wav> [extra args...]'); process.exit(2); }
const result = { schema:'phase0b.llama-server-bench.v1', exe, model, mmproj, audioFile, extra, startedAt:new Date().toISOString(), steps:[] };
async function gpu() { try { const { stdout } = await execFileP('nvidia-smi', ['--query-gpu=memory.used,memory.free,utilization.gpu','--format=csv,noheader,nounits'], { timeout:5000 }); const [used,free,util]=stdout.trim().split(',').map(x=>Number(x.trim())); return {used,free,util}; } catch { return null; } }
const base=[]; for(let i=0;i<4;i++){const g=await gpu(); if(g) base.push(g); await new Promise(r=>setTimeout(r,200));}
result.gpuBaseline={samples:base,usedMedian:base.length?[...base].sort((a,b)=>a.used-b.used)[Math.floor(base.length/2)].used:null};
let gpuPeak=0, gpuPeakAt=null, sampling=true, busy=false;
const timer=setInterval(async()=>{ if(busy) return; busy=true; try{ const g=await gpu(); if(g){ result.gpuSamples=result.gpuSamples||[]; result.gpuSamples.push({t:Date.now(),...g}); if(g.used>gpuPeak){gpuPeak=g.used; gpuPeakAt=new Date().toISOString();} } } finally { busy=false; } },250);
const port = 18000 + Math.floor(Math.random()*2000);
const args=['-m',model,'--mmproj',mmproj,'--host','127.0.0.1','--port',String(port),'--no-webui',...extra];
let child, stdout='', stderr='';
try {
  result.port=port; result.args=args; result.spawnAt=new Date().toISOString();
  child=spawn(exe,args,{cwd:path.dirname(exe),windowsHide:true,shell:false,env:{...process.env,PATH:(process.env.PHASE0B_EXTRA_DLL_DIR?process.env.PHASE0B_EXTRA_DLL_DIR+';':'')+path.dirname(exe)+';'+(process.env.PATH||process.env.Path||'')}});
  result.pid=child.pid;
  child.stdout.on('data',d=>{stdout+=d.toString(); if(stdout.length>500000) stdout=stdout.slice(-250000);});
  child.stderr.on('data',d=>{stderr+=d.toString(); if(stderr.length>500000) stderr=stderr.slice(-250000);});
  let exited=false, exitInfo=null; child.on('close',(code,signal)=>{exited=true;exitInfo={code,signal};});
  const tBoot=performance.now(); let ready=false;
  while(performance.now()-tBoot<Number(process.env.PHASE0B_SERVER_BOOT_MS||240000)){
    if(exited) break;
    try { const r=await fetch('http://127.0.0.1:'+port+'/health',{signal:AbortSignal.timeout(2000)}); if(r.ok){ const t=await r.text(); ready = t.includes('ok') || r.status===200; if(ready) break; } } catch {}
    await new Promise(r=>setTimeout(r,700));
  }
  result.bootMs=+(performance.now()-tBoot).toFixed(1); result.ready=ready;
  if(!ready){ result.error='server not ready'; result.exitInfo=exitInfo; }
  else {
    result.steps.push({tag:'health',at:new Date().toISOString(),bootMs:result.bootMs});
    const b64=fs.readFileSync(audioFile).toString('base64');
    const body={model:'qwen3-asr',messages:[{role:'user',content:[{type:'text',text:'Please transcribe the speech in this audio accurately. Output only the transcribed words.'},{type:'input_audio',input_audio:{data:b64,format:'wav'}}]}],max_tokens:96,temperature:0};
    const t=performance.now();
    let rr, status, text;
    try { rr=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(300000)}); status=rr.status; text=await rr.text(); }
    catch(e){ result.requestError=String(e?.message||e); status=0; text=''; }
    result.request={status,ms:+(performance.now()-t).toFixed(1),bodyPreview:text.slice(0,20000)};
    try{ const j=JSON.parse(text); result.request.choices=j.choices?.map(c=>({finish_reason:c.finish_reason,message:c.message})); result.request.usage=j.usage; result.request.timings=j.timings; }catch{}
    result.ok = status===200;
  }
} catch(e){ result.error = String(e?.stack||e).slice(0,3000); }
finally {
  sampling=false; clearInterval(timer);
  if(child && child.exitCode===null){ try{ spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}); }catch{}; await new Promise(r=>setTimeout(r,1500)); }
  await new Promise(r=>setTimeout(r,1000));
  result.postExitGpu=await gpu(); result.stdoutTail=stdout.slice(-20000); result.stderrTail=stderr.slice(-20000); result.stdoutBytes=stdout.length; result.stderrBytes=stderr.length;
  result.gpuPeak={usedMiB:gpuPeak||null,at:gpuPeakAt,deltaOverBaselineMiB:gpuPeak&&result.gpuBaseline.usedMedian?gpuPeak-result.gpuBaseline.usedMedian:null};
  result.finishedAt=new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile),{recursive:true}); fs.writeFileSync(outFile,JSON.stringify(result,null,2));
  console.log(JSON.stringify({ok:result.ok,ready:result.ready,bootMs:result.bootMs,request:result.request?{status:result.request.status,ms:result.request.ms,choices:result.request.choices}:null,error:result.error,gpuPeak:result.gpuPeak,postExitGpu:result.postExitGpu,stderrTail:stderr.slice(-800)}));
  process.exit(result.ok?0:1);
}
