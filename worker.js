
const FIA='https://api.flyitalyadsb.com/v2';
const PR={lat:18.25,lon:-66.45};
const safeHex=h=>/^[0-9a-f]{6}$/.test(h);
const safeCall=c=>/^[A-Z]{3}[A-Z0-9]{1,5}$/.test(c);
const ttlResponse=(data,headers,ttl)=>new Response(JSON.stringify(data),{headers:{...headers,'Cache-Control':'public, max-age='+ttl}});
function cachedPut(ctx,cache,key,res){ctx.waitUntil(cache.put(key,res.clone()).catch(()=>{}))}
async function fia(path,env,ms=6500){if(!env.FLYITALY_API_KEY)throw Error('Missing API secret');const r=await fetch(FIA+path,{headers:{'X-Api-Key':env.FLYITALY_API_KEY},signal:AbortSignal.timeout(ms)});if(!r.ok)throw Error('FlyItalyADSB HTTP '+r.status);return r.json()}
function tracePoints(data,now){if(!Array.isArray(data?.trace)||!Number.isFinite(data.timestamp))return [];return data.trace.filter(p=>Array.isArray(p)&&Number.isFinite(p[0])&&Number.isFinite(p[1])&&Number.isFinite(p[2])&&Math.abs(p[1])<=90&&Math.abs(p[2])<=180).map(p=>[data.timestamp+p[0],p[1],p[2],p[3]==='ground'?'ground':Number.isFinite(p[3])?p[3]:null]).filter(p=>p[0]>=now-8*3600&&p[0]<=now+60)}
function currentTrace(points,now){const ordered=[...new Map(points.sort((a,b)=>a[0]-b[0]).map(p=>[p[0],p])).values()];if(!ordered.length)return {points:[],departure:null};const last=ordered[ordered.length-1];if(now-last[0]>240)return {points:[],departure:null};let start=ordered.length-1;while(start>0&&ordered[start][0]-ordered[start-1][0]<=1200)start--;let track=ordered.slice(start),departure=null;if(last[3]!=='ground'&&typeof last[3]==='number'&&last[3]>1500){for(let i=track.length-2;i>=0;i--){if(track[i][3]!=='ground')continue;const next=track[i+1];if(typeof next[3]==='number'&&next[3]>=0&&next[0]-track[i][0]<=300){departure={time:track[i][0],lat:track[i][1],lon:track[i][2]};track=track.slice(i)}break}}else{let i=track.length-1;while(i>0&&track[i][3]==='ground')i--;if(i===0&&track[i][3]==='ground')track=track.slice(-1)}
// Keep real endpoints and segment breaks; decimate only within observed segments.
const segments=[];let seg=[];for(const p of track){if(seg.length&&p[0]-seg[seg.length-1][0]>300){segments.push(seg);seg=[]}seg.push(p)}if(seg.length)segments.push(seg);const total=track.length,step=Math.max(1,Math.ceil(total/700));const compact=segments.flatMap(list=>list.filter((p,i)=>i===0||i===list.length-1||i%step===0));return {points:compact,departure}}
async function getTrack(hex,env){const now=Math.floor(Date.now()/1000),date=new Date(now*1000).toISOString().slice(0,10),since=now-8*3600;let pts=tracePoints(await fia('/history/'+hex+'/'+date+'?since='+since,env),now);const prev=new Date(since*1000).toISOString().slice(0,10);if(prev!==date&&(!pts.length||!pts.some(p=>p[3]==='ground'))){try{pts=tracePoints(await fia('/history/'+hex+'/'+prev+'?since='+since,env),now).concat(pts)}catch{}}return {...currentTrace(pts,now),source:'FlyItalyADSB',sampled_at:now*1000}}
function usualRoute(data){const counts=new Map();for(const f of (Array.isArray(data?.flights)?data.flights:[])){const a=f.from,b=f.to;if(!a||!b||!a.airport||!b.airport||a.airport===b.airport)continue;const key=a.airport+'/'+b.airport;const old=counts.get(key);if(old)old.observations++;else counts.set(key,{from:a.airport,from_iata:a.iata||null,to:b.airport,to_iata:b.iata||null,observations:1})}const ranked=[...counts.values()].sort((a,b)=>b.observations-a.observations);return ranked.length&&(!ranked[1]||ranked[0].observations>ranked[1].observations)?ranked[0]:null}
// VRS standing routes are CC0 and are not today's schedules. Retain the
// full sequence so the client can distinguish successive legs using live ADS-B.
function vrsRoutes(data,call){
 const rows=Array.isArray(data)?data:[data],out=[];
 for(const r of rows){
  if(!r||String(r.callsign||'').trim().toUpperCase()!==call||!Array.isArray(r._airports)||r._airports.length<2||r._airports.length>12)continue;
  const airports=r._airports.map(p=>{if(!p||typeof p.icao!=='string'||! /^[A-Z0-9]{4}$/.test(p.icao)||!Number.isFinite(p.lat)||!Number.isFinite(p.lon)||Math.abs(p.lat)>90||Math.abs(p.lon)>180)return null;return {icao:p.icao,iata:typeof p.iata==='string'&&/^[A-Z0-9]{3}$/.test(p.iata)?p.iata:null,lat:p.lat,lon:p.lon,name:String(p.location||p.name||'').slice(0,100)}});
  for(let i=1;i<airports.length;i++){const from=airports[i-1],to=airports[i];if(from&&to&&from.icao!==to.icao&&!out.some(x=>x.from===from.icao&&x.to===to.icao))out.push({from:from.icao,from_iata:from.iata,to:to.icao,to_iata:to.iata,fromAirport:from,toAirport:to})}
 }
 return out;
}
async function routeLookup(url,headers,ctx){
 const call=(url.searchParams.get('call')||'').trim().toUpperCase(),lat=Number(url.searchParams.get('lat')),lon=Number(url.searchParams.get('lon'));
 if(!safeCall(call)||!url.searchParams.has('lat')||!url.searchParams.has('lon')||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)return new Response(JSON.stringify({error:'Invalid callsign or position'}),{headers,status:400});
 const cache=caches.default,key=new Request(url.origin+'/__cache/standing-route-v1/'+call),hit=await cache.match(key);if(hit)return hit;
 const providers=[{source:'ADSB.lol / VRS',url:'https://api.adsb.lol/api/0/routeset',init:{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({planes:[{callsign:call,lat,lng:lon}]})},shared:true},{source:'Virtual Radar Server',url:'https://vrs-standing-data.adsb.lol/routes/'+call.slice(0,2)+'/'+call+'.json',init:{headers:{Accept:'application/json'}}}];
 let errors=0;
 for(const p of providers){
  const cooldown=new Request(url.origin+'/__cache/route-provider-cooldown-v1');if(p.shared&&await cache.match(cooldown))continue;
  try{
   const r=await fetch(p.url,{...p.init,signal:AbortSignal.timeout(5000)});
   if(!r.ok){if(r.status!==404)errors++;if(p.shared&&[403,404,405,429,503].includes(r.status)){const retry=Number(r.headers.get('Retry-After'));cachedPut(ctx,cache,cooldown,ttlResponse({unavailable:true},headers,r.status===429?Math.min(86400,Math.max(300,retry||3600)):1800))}continue}
   const routes=vrsRoutes(await r.json(),call);
   if(routes.length){const res=ttlResponse({routes,source:p.source,kind:'standing',confirmed:false},headers,21600);cachedPut(ctx,cache,key,res);return res}
  }catch{errors++}
 }
 const res=ttlResponse({routes:[],unavailable:errors>0,confirmed:false},headers,errors?300:1800);cachedPut(ctx,cache,key,res);return res;
}

// Shared regional requests limit traffic to each free provider. Cache times are
// deliberately independent: adsb.lol's anonymous quota is 500/day/IP.
const SECONDARY=[
 {name:'adsb.fi',url:'https://opendata.adsb.fi/api/v3/lat/'+PR.lat+'/lon/'+PR.lon+'/dist/120',ttl:40,errorTTL:120,timeout:9000,cacheSuffix:'-v2'},
 {name:'adsb.lol',url:'https://api.adsb.lol/v2/point/'+PR.lat+'/'+PR.lon+'/120',ttl:300,errorTTL:300,timeout:5000}
];
const pendingSecondary=new Map();
function sourceSample(data,name,now=Date.now()){
 const rows=Array.isArray(data?.ac)?data.ac:Array.isArray(data?.aircraft)?data.aircraft:data?.count===0?[]:null;
 if(!rows)throw Error('Invalid '+name+' aircraft payload');
 const stamp=data.now===null||data.now===undefined?NaN:Number(data.now);
 const ms=Number.isFinite(stamp)?stamp<1e12?stamp*1000:stamp:now;
 if(!Number.isFinite(ms)||ms<now-360000||ms>now+60000)throw Error('Stale or invalid '+name+' timestamp');
 return {source:name,sampled_at:Math.min(ms,now),ac:rows};
}
function nmdist(lat,lon,p){const rad=x=>x*Math.PI/180;return 6880*Math.asin(Math.sqrt(Math.min(1,Math.sin(rad(p.lat-lat)/2)**2+Math.cos(rad(lat))*Math.cos(rad(p.lat))*Math.sin(rad(p.lon-lon)/2)**2)))}
function cooldownSeconds(r,otherwise){const v=r.headers.get('Retry-After');const seconds=v&&Number.isFinite(Number(v))?Number(v):v?Math.ceil((Date.parse(v)-Date.now())/1000):0;return Math.min(86400,Math.max(otherwise,Number.isFinite(seconds)?seconds:0))}
async function secondaryPR(p,lat,lon,radius,url,headers,ctx){
 // The secondary request covers the same fixed regional snapshot for all users.
 if(nmdist(lat,lon,PR)+radius>120)return {source:p.name,unavailable:true,reason:'outside region'};
 const cache=caches.default,key=new Request(url.origin+'/__cache/merged-pr-v1/'+p.name+(p.cacheSuffix||'')),hit=await cache.match(key);
 if(hit)return hit.json();
 if(pendingSecondary.has(p.name))return pendingSecondary.get(p.name);
 const task=(async()=>{try{
  const r=await fetch(p.url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(p.timeout)});
  if(!r.ok){const hold=r.status===429?cooldownSeconds(r,Math.max(p.errorTTL,600)):p.errorTTL;const fail={source:p.name,unavailable:true,reason:'HTTP '+r.status};await cache.put(key,ttlResponse(fail,headers,hold)).catch(()=>{});return fail}
  const d=sourceSample(await r.json(),p.name);
  await cache.put(key,ttlResponse(d,headers,p.ttl)).catch(()=>{});return d
 }catch(e){const fail={source:p.name,unavailable:true,reason:e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':String(e?.message||'').startsWith('Invalid ')||String(e?.message||'').startsWith('Stale ')?'invalid snapshot':'connection or response error'};await cache.put(key,ttlResponse(fail,headers,p.errorTTL)).catch(()=>{});return fail}})();
 pendingSecondary.set(p.name,task);try{return await task}finally{pendingSecondary.delete(p.name)}
}
function mergeAircraft(samples,lat,lon,radius,now=Date.now()){
 const valid=samples.filter(s=>s&&Array.isArray(s.ac)&&Number.isFinite(s.sampled_at)&&s.sampled_at<=now&&now-s.sampled_at<=330000);
 const primary=valid.some(s=>s.source==='FlyItalyADSB'),freshFeed=valid.some(s=>now-s.sampled_at<=65000);
 const maxAge=freshFeed?120000:300000,byHex=new Map(),ranks={'FlyItalyADSB':3,'adsb.fi':2,'adsb.lol':1};
 const useful=v=>v!==null&&v!==undefined&&v!=='';
 const hasRoute=r=>r&&['from','from_iata','to','to_iata'].some(k=>typeof r[k]==='string'&&/^[A-Z0-9]{3,4}$/.test(r[k]));
 for(const s of valid)for(const a of s.ac){
  const hex=String(a?.hex||'').toLowerCase();
  // Non-ICAO addresses use a ~ prefix in readsb; they can also be legitimate
  // tracked targets. Keep their separate identity rather than stripping it.
  if(!/^~?[0-9a-f]{6}$/.test(hex)||!Number.isFinite(a.lat)||!Number.isFinite(a.lon)||Math.abs(a.lat)>90||Math.abs(a.lon)>180)continue;
  const seen=a.seen_pos===null||a.seen_pos===undefined?null:Number(a.seen_pos);
  if(seen!==null&&(!Number.isFinite(seen)||seen<0||seen>=60))continue;
  const ts=s.sampled_at-(seen??0)*1000;if(now-ts>maxAge||ts>now)continue;
  const item={...a,hex,position_source:s.source,position_time:ts,position_age_known:seen!==null,position_sources:[s.source]};
  const old=byHex.get(hex);if(!old){byHex.set(hex,item);continue}
  const newer=item.position_time>old.position_time||item.position_time===old.position_time&&ranks[item.position_source]>ranks[old.position_source];
  const winner={...(newer?item:old)},other=newer?old:item;
  winner.position_sources=[...new Set([...winner.position_sources,...other.position_sources])];
  // Position, altitude, heading and speed stay from the same observation.
  // Only non-kinematic metadata is borrowed, never stitch different callsigns.
  for(const k of ['r','t','desc','ownOp','year','dbFlags'])if(!useful(winner[k])&&useful(other[k]))winner[k]=other[k];
  const sameFlight=String(winner.flight||'').trim().toUpperCase()&&String(winner.flight||'').trim().toUpperCase()===String(other.flight||'').trim().toUpperCase();
  if(sameFlight&&!hasRoute(winner.route)&&hasRoute(other.route))winner.route=other.route;
  if(!String(winner.flight||'').trim()&&Math.abs(winner.position_time-other.position_time)<=30000&&String(other.flight||'').trim()){winner.flight=other.flight;if(!hasRoute(winner.route)&&hasRoute(other.route))winner.route=other.route}
  byHex.set(hex,winner)
 }
 // Filter *after* deduplication so an older position inside the radius cannot
 // keep an aircraft visible after a newer observation places it outside.
 const ac=[...byHex.values()].filter(p=>nmdist(lat,lon,p)<=radius+2);
 const sources=valid.map(s=>({name:s.source,sampled_at:s.sampled_at,count:s.ac.length,contributing:ac.filter(a=>a.position_sources.includes(s.source)).length}));
 return {ac,count:ac.length,total:ac.length,now:now/1000,source:sources.map(s=>s.name).join(' + '),sources,sampled_at:valid.length?Math.max(...valid.map(s=>s.sampled_at)):now,backup:!primary,stale:!freshFeed};
}

const SWPC='https://services.swpc.noaa.gov';
async function readUpstream(url,asText=false){const res=await fetch(url,{signal:AbortSignal.timeout(9000)});if(!res.ok)throw Error('Upstream '+res.status);return asText?res.text():res.json()}
const finite=v=>v!==null&&v!==''&&v!==undefined&&Number.isFinite(Number(v))?Number(v):null;
function rows(data){if(!Array.isArray(data))return data&&typeof data==='object'?[data]:[];if(Array.isArray(data[0])){const keys=data[0];return data.slice(1).map(row=>Object.fromEntries(keys.map((k,i)=>[k,row[i]])))}return data}
function utcStamp(s){if(typeof s!=='string')return NaN;return Date.parse(s.replace(' ','T')+(/Z$|[+-]\d\d:\d\d$/.test(s)?'':'Z'))}
function latest(data,field){return rows(data).filter(x=>finite(x[field])!==null&&Number.isFinite(utcStamp(x.time_tag))&&utcStamp(x.time_tag)<=Date.now()+60000).sort((a,b)=>utcStamp(b.time_tag)-utcStamp(a.time_tag))[0]||null}
async function weatherData(){const q=new URLSearchParams({latitude:'18.3258',longitude:'-66.4066',current:'temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,pressure_msl,precipitation',hourly:'temperature_2m,precipitation_probability,weather_code',daily:'temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code',temperature_unit:'fahrenheit',wind_speed_unit:'mph',precipitation_unit:'inch',timezone:'America/Puerto_Rico',forecast_days:'5',timeformat:'unixtime'});return readUpstream('https://api.open-meteo.com/v1/forecast?'+q)}

const NWS='https://api.weather.gov';
const NWS_POINT='18.3258,-66.4066';
async function nwsRead(path){const r=await fetch(NWS+path,{headers:{'User-Agent':'MorovisSkyTracker/0.7 (https://4nc31.github.io/Morovis-Sky-Tracker/)','Accept':'application/geo+json'},signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('NWS HTTP '+r.status);return r.json()}
async function nwsGrid(url,headers,ctx){const cache=caches.default,key=new Request(url.origin+'/__cache/nws-point-v1');const hit=await cache.match(key);if(hit){const p=await hit.json();if(p.grid)return p.grid}const d=await nwsRead('/points/'+NWS_POINT),p=d?.properties;if(!p||!/^[A-Z]{3,4}$/.test(p.gridId)||!Number.isInteger(p.gridX)||!Number.isInteger(p.gridY))throw Error('Invalid NWS grid');const grid='/gridpoints/'+p.gridId+'/'+p.gridX+','+p.gridY;cachedPut(ctx,cache,key,ttlResponse({grid},headers,86400));return grid}
function nwsCode(s){s=String(s||'').toLowerCase();if(/thunder/.test(s))return 95;if(/freezing|sleet|snow/.test(s))return 71;if(/shower/.test(s))return 80;if(/rain|drizzle/.test(s))return /drizzle/.test(s)?53:63;if(/fog/.test(s))return 45;if(/partly|mostly sunny|mostly clear/.test(s))return 2;if(/cloud|overcast/.test(s))return 3;if(/sunny|clear/.test(s))return 0;return null}
function nwsTemp(p){const v=finite(p?.temperature);if(v===null)return null;return p.temperatureUnit==='C'?Math.round(v*9/5+32):p.temperatureUnit==='F'?v:null}
function nwsPop(p){const v=finite(p?.probabilityOfPrecipitation?.value);return v!==null&&v>=0&&v<=100?v:null}
function nwsPeriod(p){const start=Date.parse(p?.startTime),end=Date.parse(p?.endTime);if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return null;return {start:start/1000,end:end/1000,date:p.startTime.slice(0,10),temp:nwsTemp(p),pop:nwsPop(p),code:nwsCode(p.shortForecast),night:p.isDaytime===false,summary:String(p.shortForecast||'').slice(0,120)}}
function nwsForecast(h,d,now=Date.now()){const hour=(h?.properties?.periods||[]).map(nwsPeriod).filter(p=>p&&p.end*1000>now).slice(0,30);const group=new Map();for(const p of (d?.properties?.periods||[]).map(nwsPeriod).filter(p=>p&&p.end*1000>now)){const day=group.get(p.date)||{time:Date.parse(p.date+'T12:00:00-04:00')/1000,max:null,min:null,pop:null,code:null,dayCode:false};if(p.night){day.min=p.temp;if(!day.dayCode)day.code=p.code}else{day.max=p.temp;day.code=p.code;day.dayCode=true}if(p.pop!==null)day.pop=day.pop===null?p.pop:Math.max(day.pop,p.pop);group.set(p.date,day)}
const days=[...group.values()].filter(p=>Number.isFinite(p.time)).slice(0,5);const htime=h?.properties?.updated||h?.properties?.generatedAt, dtime=d?.properties?.updated||d?.properties?.generatedAt;const validTime=t=>Number.isFinite(Date.parse(t))&&Date.parse(t)<=now+60000&&now-Date.parse(t)<24*3600000;
return {source:'NWS San Juan',sampled_at:now,hourly:hour.length&&validTime(htime)?{time:hour.map(x=>x.start),end:hour.map(x=>x.end),temperature_2m:hour.map(x=>x.temp),precipitation_probability:hour.map(x=>x.pop),weather_code:hour.map(x=>x.code),night:hour.map(x=>x.night),summary:hour.map(x=>x.summary),issued:htime}:null,daily:days.length&&validTime(dtime)?{time:days.map(x=>x.time),temperature_2m_max:days.map(x=>x.max),temperature_2m_min:days.map(x=>x.min),precipitation_probability_max:days.map(x=>x.pop),weather_code:days.map(x=>x.code),issued:dtime}:null}}
async function nwsData(url,headers,ctx){const grid=await nwsGrid(url,headers,ctx);const r=await Promise.allSettled([nwsRead(grid+'/forecast/hourly'),nwsRead(grid+'/forecast')]);const data=nwsForecast(r[0].status==='fulfilled'?r[0].value:null,r[1].status==='fulfilled'?r[1].value:null);if(!data.hourly&&!data.daily)throw Error('NWS forecast unavailable');return data}
function nwsAlertList(d,now=Date.now()){if(!Array.isArray(d?.features))throw Error('Invalid NWS alerts');const alerts=[];for(const f of d.features){const p=f?.properties;if(!p||p.status!=='Actual'||!['Alert','Update'].includes(p.messageType))continue;const end=[Date.parse(p.expires),Date.parse(p.ends)].filter(Number.isFinite);const expires=end.length?Math.min(...end):NaN;if(!Number.isFinite(expires)||expires<=now)continue;const event=String(p.event||'').slice(0,100);if(!event)continue;alerts.push({id:String(p.id||f.id||event).slice(0,400),event,severity:String(p.severity||'Unknown'),urgency:String(p.urgency||'Unknown'),certainty:String(p.certainty||'Unknown'),expires,headline:String(p.headline||event).slice(0,350),area:String(p.areaDesc||'').slice(0,350)})}const rank={Extreme:4,Severe:3,Moderate:2,Minor:1,Unknown:0};return alerts.sort((a,b)=>(rank[b.severity]||0)-(rank[a.severity]||0)||a.expires-b.expires).slice(0,12)}
async function nwsAlerts(){const d=await nwsRead('/alerts/active?point='+NWS_POINT);return {source:'NWS San Juan',sampled_at:Date.now(),alerts:nwsAlertList(d)}}

const WSPR_BANDS=[1,3,5,7,10,14,18,21,24,28];
const WSPR_QUERY="WITH ((rx_lat BETWEEN 17.7 AND 18.65 AND rx_lon BETWEEN -67.45 AND -65.1) OR (tx_lat BETWEEN 17.7 AND 18.65 AND tx_lon BETWEEN -67.45 AND -65.1)) AS pr, ((rx_lat BETWEEN 10 AND 24 AND rx_lon BETWEEN -85 AND -58) OR (tx_lat BETWEEN 10 AND 24 AND tx_lon BETWEEN -85 AND -58)) AS carib SELECT band, uniqExactIf(id,pr) AS pr_count, uniqExactIf(id,carib AND NOT pr) AS carib_count, maxIf(distance,pr) AS pr_km, maxIf(distance,carib AND NOT pr) AS carib_km, toUnixTimestamp(maxIf(time,pr)) AS pr_last, toUnixTimestamp(maxIf(time,carib AND NOT pr)) AS carib_last FROM wspr.rx WHERE time >= now()-INTERVAL 3 HOUR AND time <= now() AND band IN (1,3,5,7,10,14,18,21,24,28) AND distance BETWEEN 100 AND 20000 AND length(rx_loc)>=4 AND length(tx_loc)>=4 AND carib GROUP BY band ORDER BY band FORMAT JSON";
async function wsprData(){const r=await fetch('https://db1.wspr.live/?query='+encodeURIComponent(WSPR_QUERY),{signal:AbortSignal.timeout(14000),headers:{'User-Agent':'WP4AI-Sky-Space-Monitor/0.5 (personal noncommercial)'}});if(!r.ok){const e=Error('WSPR HTTP '+r.status);e.status=r.status;throw e}const d=await r.json();if(!Array.isArray(d.data))throw Error('WSPR invalid response');const bands={};for(const row of d.data){const b=Number(row.band);if(!WSPR_BANDS.includes(b))continue;const c=k=>Math.max(0,Number(row[k])||0);bands[b]={pr:c('pr_count'),caribbean:c('carib_count'),prKm:c('pr_km'),caribbeanKm:c('carib_km'),prLast:c('pr_last'),caribbeanLast:c('carib_last')}}return {bands,windowHours:3,sampled_at:Date.now(),source:'WSPR.live / WSPRnet'}}
function drapParse(raw){const valid=raw.match(/Product Valid At\s*:\s*(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d)\s*UTC/i);if(!valid)return null;const when=valid[1]+'T'+valid[2]+':00Z';const lines=raw.split(/\r?\n/);const header=lines.find(l=>/^\s*-?\d+\s+-?\d+\s+-?\d+\s/.test(l)&&l.trim().split(/\s+/).length>15);if(!header)return null;const lon=header.trim().split(/\s+/).map(Number);let col=0;for(let i=1;i<lon.length;i++)if(Math.abs(lon[i]+66.4)<Math.abs(lon[col]+66.4))col=i;let best=null;for(const l of lines){const m=l.match(/^\s*(-?\d+(?:\.\d+)?)\s*\|\s*(.*)$/);if(!m)continue;const lat=Number(m[1]),values=m[2].trim().split(/\s+/).map(Number);if(values.length!==lon.length||!Number.isFinite(values[col])||values[col]<0||values[col]>100)continue;if(!best||Math.abs(lat-18.33)<Math.abs(best.lat-18.33))best={lat,lon:lon[col],value:values[col],time:when}}return best}
async function drapData(){return drapParse(await readUpstream(SWPC+'/text/drap_global_frequencies.txt',true))}
function modelParse(raw){const tag=n=>raw.match(new RegExp('<'+n+'>\\s*([^<]+?)\\s*</'+n+'>','i'))?.[1];const updated=tag('updated');if(!updated)return null;let time=Date.parse(updated.replace(/\b(\d{2})(\d{2})(?=\s*(?:GMT|UTC)\b)/i,'$1:$2'));if(!Number.isFinite(time))return null;const bands={};for(const m of raw.matchAll(/<band\b([^>]*)>\s*(Good|Fair|Poor)\s*<\/band>/gi)){const name=m[1].match(/\bname=["'](\d+m-\d+m)["']/i)?.[1],period=m[1].match(/\btime=["'](day|night)["']/i)?.[1]?.toLowerCase();if(!name||!period)continue;(bands[name]??={})[period]=m[2].toLowerCase()}return {time:new Date(time).toISOString(),bands,sunspots:finite(tag('sunspots')),xray:tag('xray')||null}}
async function hamModel(){const r=await fetch('https://www.hamqsl.com/solarxml.php',{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'WP4AI-Sky-Space-Monitor/0.5 (personal noncommercial)'}});if(!r.ok)throw Error('HamQSL HTTP '+r.status);const d=modelParse(await r.text());if(!d)throw Error('HamQSL invalid');return d}
async function getSpace(){const jobs=await Promise.allSettled([readUpstream(SWPC+'/products/summary/10cm-flux.json'),readUpstream(SWPC+'/products/noaa-planetary-k-index.json'),readUpstream(SWPC+'/products/summary/solar-wind-speed.json'),readUpstream(SWPC+'/products/summary/solar-wind-mag-field.json'),drapData()]);const v=i=>jobs[i].status==='fulfilled'?jobs[i].value:null;const val=(i,k)=>{const x=latest(v(i),k);return x?{value:finite(x[k]),time:x.time_tag}:null};const kp=latest(v(1),'Kp');return {flux:val(0,'flux'),kp:kp?{value:finite(kp.Kp_fraction??kp.Kp),a:finite(kp.a_running),time:kp.time_tag}:null,wind:val(2,'proton_speed'),bz:val(3,'bz_gsm'),drap:v(4),sampled_at:Date.now()}}

async function radarData(){const d=await readUpstream('https://mapservices.weather.noaa.gov/eventdriven/rest/services/radar/radar_base_reflectivity_time/ImageServer?f=json');const e=d?.timeInfo?.timeExtent;if(!Array.isArray(e)||!Number.isFinite(e[1]))throw Error('No radar timestamp');return {latest:e[1],earliest:e[0],sampled_at:Date.now()}}
async function environmental(path,url,headers,ctx){const cache=caches.default,key=new Request(url.origin+'/__cache/env-v2'+path);const hit=await cache.match(key);if(hit)return hit;try{const d=await (path==='/api/weather'?weatherData():path==='/api/nws'?nwsData(url,headers,ctx):path==='/api/alerts'?nwsAlerts():path==='/api/space'?getSpace():path==='/api/hf'?wsprData():path==='/api/hf-model'?hamModel():radarData());const ttl=path==='/api/hf-model'?3600:path==='/api/hf'?600:path==='/api/space'?300:path==='/api/weather'||path==='/api/nws'?600:path==='/api/alerts'?60:300;const res=ttlResponse(d,headers,ttl);cachedPut(ctx,cache,key,res);return res}catch(err){const res=ttlResponse({unavailable:true},headers,path==='/api/hf-model'?3600:path==='/api/hf'?(err.status===429?3600:600):path==='/api/alerts'?60:120);cachedPut(ctx,cache,key,res);return res}}

const origin='https://4nc31.github.io';export default {async fetch(request,env,ctx){const url=new URL(request.url);const headers={'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'GET, OPTIONS','Content-Type':'application/json','Vary':'Origin'};const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});if(request.method==='OPTIONS')return new Response(null,{status:204,headers});if(request.method!=='GET')return reply({error:'Method not allowed'},405);if(url.pathname==='/')return reply({service:'Morovis Sky Tracker',status:'ready',provider:'FlyItalyADSB',version:'0.9.0',weather:true,weatherSources:['NWS San Juan','Open-Meteo'],alerts:'NWS point',space:true,hf:['WSPR.live','HamQSL','NOAA SWPC'],routes:'observed + standing (ADSB.lol / VRS)',history:true,backup:'adsb.fi + adsb.lol',trafficSources:['FlyItalyADSB','adsb.fi','adsb.lol'],photos:true,configured:!!env.FLYITALY_API_KEY});if(['/api/weather','/api/nws','/api/alerts','/api/space','/api/radar','/api/hf','/api/hf-model'].includes(url.pathname))return environmental(url.pathname,url,headers,ctx);if(url.pathname==='/api/route-lookup')return routeLookup(url,headers,ctx);if(url.pathname==='/api/track'||url.pathname==='/api/route-history'){
 const isTrack=url.pathname==='/api/track',id=(url.searchParams.get(isTrack?'hex':'call')||'').trim(),value=isTrack?id.toLowerCase():id.toUpperCase();
 if(!(isTrack?safeHex(value):safeCall(value)))return reply({error:'Invalid aircraft or callsign'},400);
 const cache=caches.default,key=new Request(url.origin+'/__cache/'+(isTrack?'track-v1/':'route-v1/')+value),hit=await cache.match(key);if(hit)return hit;
 try{const result=isTrack?await getTrack(value,env):{route:usualRoute(await fia('/flights/callsign/'+value+'?days=7',env)),source:'FlyItalyADSB',historical:true};const res=ttlResponse(result,headers,isTrack?90:21600);cachedPut(ctx,cache,key,res);return res}catch{const res=ttlResponse(isTrack?{points:[],departure:null,unavailable:true}:{route:null,unavailable:true},headers,120);cachedPut(ctx,cache,key,res);return res}
 }if(url.pathname==='/api/photo'){
 const hex=(url.searchParams.get('hex')||'').toLowerCase();
 if(!/^[0-9a-f]{6}$/.test(hex))return reply({error:'Invalid aircraft hex'},400);
 const key=new Request(url.origin+'/api/photo?hex='+hex);
 const cache=caches.default;const hit=await cache.match(key);if(hit)return hit;
 try{
  const upstream=await fetch('https://api.planespotters.net/pub/photos/hex/'+hex,{headers:{'User-Agent':'MorovisSkyTracker/0.2 (https://4nc31.github.io/Morovis-Sky-Tracker/)'},signal:AbortSignal.timeout(6500)});
  if(!upstream.ok)return reply({error:'Photo provider HTTP '+upstream.status},502);
  const data=await upstream.json();const p=data.photos?.[0];
  const valid=(value,domains)=>{try{const u=new URL(value);return u.protocol==='https:'&&domains.some(d=>u.hostname===d||u.hostname.endsWith('.'+d))}catch{return false}};
  const src=p?.thumbnail_large?.src||p?.thumbnail?.src;
  const photo=valid(src,['planespotters.net','plnspttrs.net'])&&valid(p?.link,['planespotters.net'])&&typeof p?.photographer==='string'&&p.photographer.trim()?{src,link:p.link,photographer:p.photographer}:{};
  const response=new Response(JSON.stringify(photo),{headers:{...headers,'Cache-Control':'public, max-age=3600'}});ctx.waitUntil(cache.put(key,response.clone()));return response;
 }catch{return reply({error:'Photo unavailable'},502)}
}if(url.pathname!=='/api/aircraft')return reply({error:'Not found'},404);const lat=Number(url.searchParams.get('lat')),lon=Number(url.searchParams.get('lon')),radius=Number(url.searchParams.get('radius'));if(!url.searchParams.has('lat')||!url.searchParams.has('lon')||!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180||![5,15,25,50].includes(radius))return reply({error:'Invalid coordinates or radius'},400);const a=lat.toFixed(2),b=lon.toFixed(2);const key=new Request(url.origin+'/api/aircraft?lat='+a+'&lon='+b+'&radius='+radius+'&schema=merged1');const cache=caches.default;const cached=await cache.match(key);if(cached)return cached;
const jobs=await Promise.allSettled([
 fia('/lat/'+a+'/lon/'+b+'/dist/'+Math.ceil(radius*1.852+2)+'?with=route',env,6500).then(d=>sourceSample(d,'FlyItalyADSB')),
 ...SECONDARY.map(p=>secondaryPR(p,lat,lon,radius,url,headers,ctx))
]);
const samples=jobs.filter(j=>j.status==='fulfilled'&&j.value&&!j.value.unavailable).map(j=>j.value);
const networkStatus=['FlyItalyADSB',...SECONDARY.map(p=>p.name)].map((name,i)=>{const j=jobs[i];return {name,available:j.status==='fulfilled'&&!!j.value&&!j.value.unavailable,reason:j.status==='fulfilled'?j.value?.reason||null:'connection or response error'}});
if(!samples.length)return reply({error:'ADS-B networks unavailable'},502);
const merged={...mergeAircraft(samples,lat,lon,radius),network_status:networkStatus};
if(!merged.sources.length)return reply({error:'ADS-B snapshots expired'},502);
const res=ttlResponse(merged,headers,merged.stale?10:20);cachedPut(ctx,cache,key,res);return res
}};
