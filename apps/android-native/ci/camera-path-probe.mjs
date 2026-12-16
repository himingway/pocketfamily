import http from 'node:http';
import cp from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {chromium} from 'playwright-core';
const mtx=cp.spawn('./mediamtx',['mtx.yml'],{stdio:['ignore','ignore','inherit']});
const proxy=http.createServer(async(req,res)=>{
  if(req.url==='/')return res.end('<!doctype html><meta charset=utf-8><title>Disposable synthetic test</title>');
  if(!req.url.startsWith('/m/')) {res.writeHead(404);return res.end();}
  try {
    const b=[];for await(const chunk of req)b.push(chunk);
    const r=await fetch('http://127.0.0.1:18889'+req.url.slice(2),{method:req.method,headers:req.headers['content-type']?{'content-type':req.headers['content-type']}:{},body:b.length?Buffer.concat(b):undefined});
    const h={};for(const k of ['content-type','location','etag']){const v=r.headers.get(k);if(v)h[k]=k==='location'?'/m'+v:v;}
    res.writeHead(r.status,h);res.end(Buffer.from(await r.arrayBuffer()));
  } catch(e) {res.writeHead(502);res.end('local proxy error');}
});
await new Promise(r=>proxy.listen(18223,'127.0.0.1',r));
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.PF_CHROMIUM || undefined,
    args: ['--autoplay-policy=no-user-gesture-required'],
    timeout: 15000,
  });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:18223/', {timeout: 8000});
  const test=async function () {
    const pause=t=>new Promise(r=>setTimeout(r,t)), output=[];
    const run=async variant=>{
      const path='/m/call/'+(variant==='bare'?'dad':'home');
      const audio = new AudioContext(); const osc=audio.createOscillator(), gain=audio.createGain(), dst=audio.createMediaStreamDestination();
      gain.gain.value=0.06; osc.connect(gain);gain.connect(dst);osc.start();await audio.resume();
      const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
      const ctx=canvas.getContext('2d'); let ticks=0;
      const black=document.createElement('canvas');black.width=320;black.height=180;
      const dark=black.getContext('2d');
      function draw(){
        ctx.fillStyle=ticks++%2?'red':'green';ctx.fillRect(0,0,320,180);
        dark.fillStyle='black';dark.fillRect(0,0,320,180);
      }
      draw(); const timer=setInterval(draw,100);
      const video=canvas.captureStream(10).getVideoTracks()[0];
      const placeholder=black.captureStream(10).getVideoTracks()[0];
      const pub=new RTCPeerConnection(), sub=new RTCPeerConnection();
      const ats=dst.stream.getAudioTracks()[0];pub.addTransceiver(ats,{direction:'sendonly'});
      const sender=pub.addTransceiver(variant==='bare'?'video':placeholder,{direction:'sendonly'}).sender;
      sub.addTransceiver('audio',{direction:'recvonly'});sub.addTransceiver('video',{direction:'recvonly'});
      const shown=document.createElement('video');shown.muted=true;shown.autoplay=true;shown.playsInline=true;
      sub.addEventListener('track',e=>{
        if(e.track.kind==='video'){shown.srcObject=new MediaStream([e.track]);shown.play().catch(()=>{});}
      });
      const sampleCanvas=document.createElement('canvas');sampleCanvas.width=sampleCanvas.height=1;
      const sample=sampleCanvas.getContext('2d',{willReadFrequently:true});
      function sampledColor(){
        if(shown.readyState<2||!shown.videoWidth)return null;
        sample.drawImage(shown,0,0,1,1);
        return Array.from(sample.getImageData(0,0,1,1).data).slice(0,3);
      }
      const report={variant}, resources=[];let stage='whip';
      const negotiate=async(pc,mode)=>{
        await pc.setLocalDescription(await pc.createOffer());
        for(let i=0;pc.iceGatheringState!=='complete'&&i<80;i++)await pause(25);
        const response=await fetch(path+'/'+mode,{method:'POST',headers:{'content-type':'application/sdp'},body:pc.localDescription.sdp,signal:AbortSignal.timeout(16000)});
        report[mode]=response.status;
        if(response.status!==201)throw Error(mode+' HTTP '+response.status+': '+(await response.text()).slice(0,500));
        resources.push(response.headers.get('location'));
        const sdp=await response.text(); report[mode+'AnswerVideo']=sdp.split(/\r?\n/).find(s=>s.startsWith('m=video '));
        await pc.setRemoteDescription({type:'answer',sdp});
        for(let i=0;pc.connectionState!=='connected'&&i<100;i++)await pause(50);
        if(pc.connectionState!=='connected')throw Error(mode+' '+pc.connectionState);
      };
      const stats=async()=>{const r={audio:0,pictures:0};(await sub.getStats()).forEach(s=>{if(s.type==='inbound-rtp'&&s.kind==='audio')r.audio+=s.packetsReceived||0;if(s.type==='inbound-rtp'&&s.kind==='video')r.pictures+=s.framesDecoded||0;});return r;};
      try {
        await negotiate(pub,'whip');await pause(3000);stage='whep-with-camera-off';await negotiate(sub,'whep');
        await pause(1800);report.before={...await stats(),color:sampledColor()};
        stage='turn-camera-on';await sender.replaceTrack(video);
        await pause(2500);report.on={...await stats(),color:sampledColor()};
        stage='turn-camera-off';await sender.replaceTrack(variant==='bare'?null:placeholder);
        await pause(1800);report.after={...await stats(),color:sampledColor()};report.connected=[pub.connectionState,sub.connectionState];
      } catch(e){report.failedAt=stage;report.reason=String(e);}
      finally {for(const url of resources.reverse()){if(url)await fetch(url,{method:'DELETE',signal:AbortSignal.timeout(3000)}).catch(()=>{});}pub.close();sub.close();await audio.close();clearInterval(timer);video.stop();placeholder.stop();ats.stop();}
      return report;
    };
    output.push(await run('bare'));output.push(await run('placeholder'));return output;
  };
  const results = await page.evaluate(test);
  fs.writeFileSync('result.json', JSON.stringify(results,null,2));
  console.log(JSON.stringify(results,null,2));
  // Reject infrastructure/non-audio runs; preserve both experimental results in the artifact.
  const control=results.find(r=>r.variant==='placeholder');
  assert.ok(control?.after?.audio>control?.on?.audio && control.on.audio>control.before.audio,
    'The positive control must sustain audio RTP through both switches');
} finally {
  try {await browser?.close();} finally {mtx.kill();proxy.close();}
}
