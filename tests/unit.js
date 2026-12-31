const o = require(require('path').join(__dirname,'..','obd.js'));
const fs=require('fs'), vm=require('vm');
const ctx={}; vm.createContext(ctx); vm.runInContext(fs.readFileSync(require('path').join(__dirname,'..','codes.js'),'utf8')+';this.lookupCode=lookupCode;this.CODES=CODES;',ctx);
const eq=(a,b,n)=>console.log(JSON.stringify(a)===JSON.stringify(b)?'ok ':'FAIL', n, JSON.stringify(a));
eq(o.parseDtcs('43020171017 4\r\r>'.replace(' ',''),'43',true),['P0171','P0174'],'can single');
eq(o.parseDtcs('4300\r\r>','43',true),[],'can none');
eq(o.parseDtcs('NO DATA\r\r>','47',true),[],'nodata');
eq(o.parseDtcs('43 01 71 01 74 00 00\r>','43',false),['P0171','P0174'],'non-can');
eq(o.parseDtcs('00A\r0:43040171017401\r1:300420AAAAAAAA\r\r>','43',true),['P0171','P0174','P0130','P0420'],'multiframe');
eq(o.parseDtcs('430101 71\r4300\r>','43',true),['P0171'],'two ecus');
eq(o.decodeDtc('C123'),'U0123','U');
const s=o.parseStatus('410182076504\r>');
console.log(JSON.stringify(s));
const s2=o.parseStatus('SEARCHING...\r4101000765 00\r>');
console.log(JSON.stringify(s2), o.smogVerdict(s2,{stored:[],pending:[],permanent:[]}).title);
console.log(ctx.lookupCode('P0303').c.length, ctx.lookupCode('P1234').t, Object.keys(ctx.CODES).length);
eq(o.decodePid('410C0BB8\r>','01','0C'),750,'rpm');
eq(o.decodePid('41057F\r>','01','05'),189,'coolant F');
eq(o.decodePid('410791\r>','01','07'),13.3,'ltft');
eq(o.decodePid('420C000CB0\r>','02','0C'),812,'freeze rpm');
eq(o.decodePid('NO DATA\r>','01','0C'),null,'pid nodata');
eq(o.parseVin('014\r0:4902014A5448\r1:424B3236325837\r2:32303132333435\r>'),'JTHBK262X72012345','vin can');
eq(o.parseAtrv('12.6V\r>'),12.6,'atrv');
eq(o.smogVerdict({mil:false,monitors:[{name:'Catalytic converter',ready:false}]},{stored:[],pending:[],permanent:[]},{warmups:3,miles:40}).detail.includes('3 warm-ups and 40 miles'),true,'progress text');
// ---- smog plan ----
{
  const vm2 = require('vm'), fs2 = require('fs'), path2 = require('path'), c2 = {}; vm2.createContext(c2);
  for (const f of ['codes.js', 'obd.js', 'smogplan.js']) vm2.runInContext(fs2.readFileSync(path2.join(__dirname, '..', f), 'utf8'), c2);
  const P = (r) => vm2.runInContext('buildSmogPlan(' + JSON.stringify(r) + ')', c2);
  const fail = { status: { mil: true, monitors: [{ name: 'Catalytic converter', ready: true }, { name: 'Fuel vapor (EVAP)', ready: false }] },
    codes: { stored: ['P0420', 'P0171', 'P0174'], pending: [], permanent: [] }, voltage: 12.6, rpm: 0 };
  const p = P(fail);
  eq(p.ready, false, 'plan: not ready');
  eq(p.steps[0].title.startsWith('Fix P0171 and P0174'), true, 'plan: lean pair merged and first');
  eq(p.steps.findIndex((s) => /P0420/.test(s.title)) > 0, true, 'plan: converter after fuel trim');
  eq(p.steps.some((s) => s.links.some((l) => /arb\.ca\.gov/.test(l.url))), true, 'plan: CARB link on converter');
  eq(p.steps.filter((s) => /^mon-/.test(s.id)).length, 2, 'plan: all monitors to re-set after clear');
  const ok = P({ status: { mil: false, monitors: [{ name: 'Catalytic converter', ready: true }] }, codes: { stored: [], pending: [], permanent: [] } });
  eq(ok.ready && ok.steps.length === 1 && ok.steps[0].id === 'prep', true, 'plan: ready → prep only');
  const weak = P({ status: { mil: false, monitors: [] }, codes: { stored: [], pending: [], permanent: [] }, voltage: 11.8, rpm: 0 });
  eq(weak.steps[0].id, 'battery', 'plan: weak battery first');
}
