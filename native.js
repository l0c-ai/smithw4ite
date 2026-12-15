/* Smithw4ite phone app and web version: talks to Ano's key server instead of Claude, and (in the Android app) sets the daily pull reminder. */
(function(){
  const C=window.SW_CONFIG||{};
  const devId=(()=>{try{let v=localStorage.getItem('sw.device');if(!v){v=(crypto.randomUUID?crypto.randomUUID():String(Date.now())+Math.random().toString(16).slice(2)).replace(/[^A-Za-z0-9-]/g,'');localStorage.setItem('sw.device',v)}return v}catch(e){return 'nostorage-'+Date.now()}})();
  const getCode=()=>{try{return localStorage.getItem('sw.code')||''}catch(e){return ''}};
  const setCode=v=>{try{v?localStorage.setItem('sw.code',v):localStorage.removeItem('sw.code')}catch(e){}};
  const askCode=wrong=>{let v=null;try{v=window.prompt(wrong?'That friend code didn\'t work. Check the message Ano sent you and type it again.':'Smithw4ite needs the friend code from the message Ano sent you. Type it here once.','')}catch(e){}
    return (v||'').trim()};
  const err=(code,text)=>{const e=new Error(code);e.code=code;if(text)e.text=text;return e};
  const toData=b=>new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=()=>rej(r.error);r.readAsDataURL(b)});

  async function ai(turns,opts){
    opts=opts||{};
    if(!C.server)throw err('offline');
    const msgs=turns.map(t=>({role:t.role,content:String(t.content)}));
    if(opts.images&&opts.images.length){
      let i=msgs.length-1;while(i>0&&msgs[i].role!=='user')i--;
      const urls=await Promise.all(opts.images.slice(0,4).map(toData));
      msgs[i]={role:'user',content:[{type:'text',text:msgs[i].content},...urls.map(u=>({type:'image_url',image_url:{url:u}}))]};
    }
    let r,asked=false;
    for(;;){
      const h={'content-type':'application/json','x-device':devId,'x-app':C.token||''},code=getCode();
      if(code)h['x-code']=encodeURIComponent(code);
      try{r=await fetch(C.server.replace(/\/+$/,'')+'/chat',{method:'POST',headers:h,body:JSON.stringify({messages:msgs,max_tokens:900}),signal:opts.signal})}
      catch(e){if(opts.signal&&opts.signal.aborted)throw err('cancelled');throw err('offline')}
      if(r.status!==401||asked)break;
      let j={};try{j=await r.clone().json()}catch(e){}
      if(j.error!=='need_code'&&j.error!=='bad_code')break;
      asked=true;
      const typed=askCode(j.error==='bad_code');
      if(!typed)throw err('need_code');
      setCode(typed);
    }
    if(!r.ok){let j={};try{j=await r.json()}catch(e){}
      const c=j.error;if(c==='need_code'||c==='bad_code'){setCode('');throw err(c)}if(c==='daily_limit'||c==='server_busy'||c==='rate_limited')throw err(c);
      if(opts.images&&opts.images.length&&r.status===502&&/image/i.test(j.detail||''))throw err('image_rejected');
      throw err('upstream')}
    const rd=r.body.getReader(),dec=new TextDecoder();let buf='',text='';
    try{
      for(;;){const {done,value}=await rd.read();if(done)break;buf+=dec.decode(value,{stream:true});
        let k;while((k=buf.indexOf('\n'))>=0){const line=buf.slice(0,k).trim();buf=buf.slice(k+1);
          if(!line.startsWith('data:'))continue;const d=line.slice(5).trim();if(d==='[DONE]')continue;
          let j;try{j=JSON.parse(d)}catch(e){continue}
          if(j.error)throw err('upstream',text||undefined);
          const piece=j.choices&&j.choices[0]&&j.choices[0].delta&&j.choices[0].delta.content;
          if(piece){text+=piece;if(opts.onText)try{opts.onText({text})}catch(e){}}}}
    }catch(e){
      if(e&&e.code)throw e;
      if(opts.signal&&opts.signal.aborted)throw err('cancelled',text||undefined);
      throw err('upstream',text||undefined)}
    if(!text.trim())throw err('empty_completion');
    return {text};
  }
  ai.limits=async()=>({images:{maxCount:4,maxInputBytes:2000000}});
  window.SW_AI=ai;
  // Read aloud: the key server turns an answer into speech (paid voice, from Ano's key).
  async function speak(text,opts){
    opts=opts||{};
    if(!C.server)throw err('offline');
    const h={'content-type':'application/json','x-device':devId,'x-app':C.token||''},code=getCode();
    if(code)h['x-code']=encodeURIComponent(code);
    let r;
    try{r=await fetch(C.server.replace(/\/+$/,'')+'/speak',{method:'POST',headers:h,body:JSON.stringify({text:String(text||'').slice(0,4000),voice:opts.voice||''}),signal:opts.signal})}
    catch(e){if(opts.signal&&opts.signal.aborted)throw err('cancelled');throw err('offline')}
    if(!r.ok){let j={};try{j=await r.json()}catch(e){}
      const c=j.error;if(c==='need_code'||c==='bad_code'){setCode('');throw err(c)}
      if(c==='daily_limit'||c==='too_long')throw err(c);
      if(r.status===404)throw err('speech_off');
      throw err('upstream')}
    const b=await r.blob();
    if(!b.size)throw err('upstream');
    return b.type?b:new Blob([b],{type:'audio/mpeg'});
  }
  window.SW_SPEAK=speak;
  // Voice chat: the phone's or browser's own speech-to-text (free).
  const WebSR=window.SpeechRecognition||window.webkitSpeechRecognition;
  const srLang=()=>navigator.language||'en-US';
  const NSR=()=>{const c=window.Capacitor;return c&&c.Plugins&&c.Plugins.SpeechRecognition};
  async function listenNative(o){
    const N=NSR();if(!N)throw err('listen_failed');
    let p={};try{p=await N.checkPermissions()}catch(e){}
    if(!p||p.speechRecognition!=='granted'){try{p=await N.requestPermissions()}catch(e){p={}}}
    if(!p||p.speechRecognition!=='granted')throw err('mic_denied');
    let text='',ended=false,quiet=false,user=false,heardEnd=false,t1=null,poll=null;const subs=[];
    const drop=()=>{clearInterval(poll);clearTimeout(t1);for(const x of subs)Promise.resolve(x).then(h=>h&&h.remove&&h.remove()).catch(()=>{})};
    const finish=()=>{if(ended)return;ended=true;drop();if(!quiet&&o.onEnd)o.onEnd(text,user?'user':text?'ended':'nothing')};
    const soon=ms=>{if(ended)return;clearTimeout(t1);t1=setTimeout(finish,ms)};
    try{
      subs.push(N.addListener('partialResults',d=>{const m=d&&d.matches&&d.matches[0];if(!m||ended)return;text=m;if(o.onText)o.onText(text);if(heardEnd)soon(400)}));
      subs.push(N.addListener('listeningState',d=>{if(d&&d.status==='stopped'){heardEnd=true;soon(1500)}}));
      await N.start({language:srLang(),maxResults:1,partialResults:true,popup:false});
    }catch(e){ended=true;drop();throw err('listen_failed')}
    poll=setInterval(async()=>{if(ended)return;try{const r=await N.isListening();if(r&&!r.listening&&!heardEnd){heardEnd=true;soon(1500)}}catch(e){}},1000);
    return {stop(){if(ended)return;user=true;heardEnd=true;try{N.stop()}catch(e){}soon(1500)},
            cancel(){if(ended)return;quiet=true;try{N.stop()}catch(e){}finish()}};
  }
  function listenWeb(o){
    return new Promise((res,rej)=>{
      let r;try{r=new WebSR()}catch(e){rej(err('listen_failed'));return}
      let fin='',cur='',started=false,ended=false,quiet=false,user=false,bad='';
      const text=()=>(fin+' '+cur).replace(/\s+/g,' ').trim();
      const h={stop(){if(ended)return;user=true;try{r.stop()}catch(e){}},cancel(){if(ended)return;quiet=true;try{r.abort()}catch(e){}}};
      r.lang=srLang();r.continuous=true;r.interimResults=true;r.maxAlternatives=1;
      r.onstart=()=>{started=true;res(h)};
      r.onresult=e=>{fin='';cur='';for(let i=0;i<e.results.length;i++){const x=e.results[i][0].transcript;if(e.results[i].isFinal)fin+=' '+x;else cur+=' '+x}if(o.onText&&!quiet)o.onText(text())};
      r.onerror=e=>{bad=e&&e.error||'x'};
      r.onend=()=>{if(ended)return;ended=true;
        if(!started){rej(err(bad==='not-allowed'||bad==='service-not-allowed'?'mic_denied':bad==='network'?'offline':'listen_failed'));return}
        if(!quiet&&o.onEnd)o.onEnd(text(),user?'user':text()?'ended':'nothing')};
      try{r.start()}catch(e){ended=true;rej(err('listen_failed'))}
    });
  }
  window.SW_LISTEN={
    async available(){if(window.Capacitor){const N=NSR();if(!N)return false;try{return !!(await N.available()).available}catch(e){return false}}return !!WebSR},
    start(o){o=o||{};return window.Capacitor?listenNative(o):WebSR?listenWeb(o):Promise.reject(err('listen_failed'))}
  };
  // Messages for a missing or wrong friend code.
  addEventListener('DOMContentLoaded',()=>{try{ERR.need_code='Smithw4ite needs the friend code from Ano\'s message. Send your message again to type it in.';ERR.bad_code='That friend code didn\'t work. Send your message again to type it in.'}catch(e){}});

  const P=()=>(window.Capacitor&&window.Capacitor.Plugins)||{};
  if(!window.Capacitor){
    window.SW_NATIVE={web:true,
      async setReminder(){return 'none'},
      async saveFile(name,text){
        const u=URL.createObjectURL(new Blob([text],{type:'application/json'}));
        const a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();
        setTimeout(()=>URL.revokeObjectURL(u),60000);
        return 'Saved. Look for '+name+' in your downloads (on iPhone, the Files app).';
      }
    };
    return;
  }
  window.SW_NATIVE={
    async setReminder(on,time){
      const LN=P().LocalNotifications;if(!LN)return 'none';
      try{await LN.cancel({notifications:[{id:1}]})}catch(e){}
      if(!on)return 'off';
      let p=await LN.checkPermissions();if(p.display!=='granted')p=await LN.requestPermissions();
      if(p.display!=='granted')return 'denied';
      const [h,m]=String(time||'09:00').split(':').map(Number);
      await LN.schedule({notifications:[{id:1,title:'Smithw4ite',body:'Time for your daily pull. Which card is waiting for you today?',schedule:{on:{hour:h||0,minute:m||0},allowWhileIdle:true},extra:{go:'pull'}}]});
      return 'on';
    },
    async saveFile(name,text){
      const FS=P().Filesystem,SH=P().Share;if(!FS||!SH)throw new Error('none');
      const w=await FS.writeFile({path:name,data:text,directory:'CACHE',encoding:'utf8'});
      await SH.share({title:'Smithw4ite backup',files:[w.uri],dialogTitle:'Save your backup'});
      return 'Choose where to keep it, like Google Drive or Files.';
    }
  };
  // Tapping the reminder opens the daily pull.
  setTimeout(()=>{try{const LN=P().LocalNotifications;if(LN)LN.addListener('localNotificationActionPerformed',()=>{location.hash='pull'})}catch(e){}},0);
})();
