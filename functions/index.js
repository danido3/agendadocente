'use strict';
/* Agenda IPIA — feed Apple Calendar. Deploy separately with Firebase CLI.
   All reads use the Admin SDK; the public endpoint only accepts a random bearer URL.
   Never store raw tokens in Firestore or browser storage. */
const crypto=require('node:crypto');
const {onCall,onRequest,HttpsError}=require('firebase-functions/v2/https');
const {initializeApp,getApps}=require('firebase-admin/app');
const {getFirestore,FieldValue}=require('firebase-admin/firestore');
if(!getApps().length)initializeApp();
const db=getFirestore(),region='europe-west1';
const CAL_COLLECTION='agendaCalendarTokens';
const secretHash=token=>crypto.createHash('sha256').update(token).digest('hex');
const settingsRef=uid=>db.doc('users/'+uid+'/integrations/appleCalendar');
const calendarRef=uid=>db.doc('users/'+uid+'/data/agenda');
const assertAuth=request=>{
 if(!request.auth?.uid)throw new HttpsError('unauthenticated','Accedi a Firebase con Google.');
 return request.auth.uid;
};
const baseUrl='https://'+region+'-agenda-ipia.cloudfunctions.net/appleCalendarFeed?token=';
exports.appleCalendarStatus=onCall({region},async request=>{
 const uid=assertAuth(request);
 const doc=await settingsRef(uid).get();
 return {active:doc.exists&&!!doc.data()?.tokenHash};
});
exports.appleCalendarCreate=onCall({region},async request=>{
 const uid=assertAuth(request);
 const token=crypto.randomBytes(32).toString('base64url'),hash=secretHash(token);
 const ref=settingsRef(uid),map=db.collection(CAL_COLLECTION).doc(hash);
 await db.runTransaction(async tx=>{
  const prior=await tx.get(ref);
  const old=prior.exists?prior.data()?.tokenHash:null;
  if(old)tx.delete(db.collection(CAL_COLLECTION).doc(old));
  tx.set(ref,{tokenHash:hash,updatedAt:FieldValue.serverTimestamp()});
  tx.create(map,{uid,createdAt:FieldValue.serverTimestamp()});
 });
 return {url:baseUrl+encodeURIComponent(token)};
});
exports.appleCalendarRevoke=onCall({region},async request=>{
 const uid=assertAuth(request),ref=settingsRef(uid);
 await db.runTransaction(async tx=>{
  const old=await tx.get(ref);
  if(old.exists&&old.data()?.tokenHash)tx.delete(db.collection(CAL_COLLECTION).doc(old.data().tokenHash));
  tx.delete(ref);
 });
 return {active:false};
});
const validDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&!Number.isNaN(Date.parse(s+'T12:00:00Z'));
const validTime=s=>typeof s==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(s);
const iso=d=>d.toISOString().slice(0,10),compact=s=>s.replace(/[-:]/g,'');
const addDays=(d,n)=>new Date(d.getTime()+n*86400000);
const weekdays={'1':1,'2':2,'3':3,'4':4,'5':5,'6':6};
function easter(y){
 const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k+7)%7,m=Math.floor((a+11*h+22*l)/451),month=Math.floor((h+l-7*m+114)/31),day=(h+l-7*m+114)%31+1;
 return new Date(Date.UTC(y,month-1,day));
}
const fixedHolidays=new Set(['01-01','01-06','04-25','05-01','06-02','08-15','11-01','12-08','12-25','12-26']);
function closed(date,closures){
 if(fixedHolidays.has(date.slice(5)))return true;
 const year=Number(date.slice(0,4)),e=easter(year),d=iso(e);
 if(date===d||date===iso(addDays(e,1)))return true;
 return closures.some(c=>validDate(c.start)&&validDate(c.end)&&c.start<=date&&date<=c.end);
}
function escapeText(v){return String(v??'').replace(/\\/g,'\\\\').replace(/\r?\n/g,'\\n').replace(/,/g,'\\,').replace(/;/g,'\\;');}
function fold(line){
 // Fold at 70 UTF-8 bytes, without breaking code points.
 let out='',part='';
 for(const ch of line){if(Buffer.byteLength(part+ch,'utf8')>70){out+=part+'\r\n ';part=ch}else part+=ch}
 return out+part;
}
const timeStamp=()=>new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
function linesFor(entry,day,uid,dtstamp,recurrence){
 const dateTime=(d,t)=>compact(d)+'T'+compact(t)+'00';
 const subject=String(entry.subject||'Attività').trim();
 const classroom=String(entry.classroom||'').trim();
 const name=(entry.type==='lesson'&&classroom?subject+' · '+classroom:subject).slice(0,200);
 const descr=[entry.type==='lesson'?'Lezione settimanale':'Impegno scolastico',entry.classroom?'Classe: '+entry.classroom:'',entry.note||''].filter(Boolean).join('\n');
 const base=['BEGIN:VEVENT','UID:'+escapeText(uid),'DTSTAMP:'+dtstamp,
  'SUMMARY:'+escapeText(name),
  'DTSTART;TZID=Europe/Rome:'+dateTime(day,entry.start),
  'DTEND;TZID=Europe/Rome:'+dateTime(day,entry.end),
  'DESCRIPTION:'+escapeText(descr)];
 if(entry.room)base.push('LOCATION:'+escapeText(entry.room));
 if(recurrence){base.push('RRULE:FREQ=WEEKLY;COUNT='+recurrence.count);if(recurrence.exdates.length)base.push('EXDATE;TZID=Europe/Rome:'+recurrence.exdates.map(d=>dateTime(d,entry.start)).join(','));}
 base.push('END:VEVENT');
 return base;
}
function buildICS(snapshot,uid){
 if(!snapshot||!Array.isArray(snapshot.entries))throw Error('Dati calendario non disponibili');
 const now=new Date(),y=now.getUTCFullYear(),m=now.getUTCMonth()+1,academic=m>=7?y:y-1;
 const closures=Array.isArray(snapshot.closures)?snapshot.closures:[];
 const stamp=timeStamp(),out=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Agenda IPIA//Calendario Apple//IT','CALSCALE:GREGORIAN','METHOD:PUBLISH','X-WR-CALNAME:Agenda IPIA','X-WR-TIMEZONE:Europe/Rome',
 'BEGIN:VTIMEZONE','TZID:Europe/Rome','X-LIC-LOCATION:Europe/Rome','BEGIN:DAYLIGHT','TZOFFSETFROM:+0100','TZOFFSETTO:+0200','TZNAME:CEST','DTSTART:19700329T020000','RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU','END:DAYLIGHT','BEGIN:STANDARD','TZOFFSETFROM:+0200','TZOFFSETTO:+0100','TZNAME:CET','DTSTART:19701025T030000','RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU','END:STANDARD','END:VTIMEZONE'];
 const entries=snapshot.entries.slice(0,20000);
 for(const entry of entries){
  if(!entry||!['lesson','event'].includes(entry.type)||!validTime(entry.start)||!validTime(entry.end)||entry.end<=entry.start)continue;
  const id=String(entry.id||'').slice(0,100);if(!id)continue;
  if(entry.type==='event'){
   if(!validDate(entry.date))continue;
   out.push(...linesFor(entry,entry.date,'entry-'+secretHash(uid+':'+id).slice(0,30)+'@agenda-ipia',stamp,null));
   continue;
  }
  const dow=weekdays[String(entry.day)];if(!dow)continue;
  for(let schoolYear=academic-1;schoolYear<=academic+1;schoolYear++){
   const first=new Date(Date.UTC(schoolYear,8,1)),last=new Date(Date.UTC(schoolYear+1,5,30));
   const delta=(dow-first.getUTCDay()+7)%7,firstMatch=addDays(first,delta);
   if(firstMatch>last)continue;
   const dates=[];
   for(let d=firstMatch;d<=last;d=addDays(d,7))dates.push(iso(d));
   const exclusions=dates.filter(d=>closed(d,closures));
   out.push(...linesFor(entry,dates[0],'lesson-'+secretHash(uid+':'+id+':'+schoolYear).slice(0,30)+'@agenda-ipia',stamp,{count:dates.length,exdates:exclusions}));
  }
 }
 out.push('END:VCALENDAR');
 return out.map(fold).join('\r\n')+'\r\n';
}
exports.appleCalendarFeed=onRequest({region,cors:false},async (req,res)=>{
 res.set('Cache-Control','private, no-store, max-age=0');
 if(req.method!=='GET'){res.status(405).send('Method Not Allowed');return}
 const token=req.query.token;
 if(typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token)){res.status(404).send('Not Found');return}
 try{
  const hash=secretHash(token),map=await db.collection(CAL_COLLECTION).doc(hash).get();
  if(!map.exists){res.status(404).send('Not Found');return}
  const uid=map.data()?.uid;
  if(typeof uid!=='string'){res.status(404).send('Not Found');return}
  const [settings,agenda]=await Promise.all([settingsRef(uid).get(),calendarRef(uid).get()]);
  if(!settings.exists||settings.data()?.tokenHash!==hash){res.status(404).send('Not Found');return}
  if(!agenda.exists||!agenda.data()?.snapshot){res.status(503).send('Calendario cloud non ancora disponibile');return}
  const ics=buildICS(agenda.data().snapshot,uid);
  res.set('Content-Type','text/calendar; charset=utf-8');
  res.set('Content-Disposition','inline; filename="agenda-ipia.ics"');
  res.status(200).send(ics);
 }catch(err){console.error('Apple calendar feed failed',err);res.status(503).send('Calendario temporaneamente non disponibile')}
});
