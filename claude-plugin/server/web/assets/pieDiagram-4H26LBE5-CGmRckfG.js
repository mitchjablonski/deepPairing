import{$t as e,I as t,Mn as n,Nt as r,Pt as i,Xt as a,_n as o,an as s,gn as c,gt as l,j,jn as d,nn as f,on as p,rn as m,tn as h,yn as g,yt as _}from"./mermaid.core-uvImuwY9.js";import{t as v}from"./ordinal-BDEzSJ7C.js";import{t as y}from"./arc-C-UDVRUE.js";import{t as b}from"./chunk-4BX2VUAB-BPED2tTg.js";import{t as x}from"./mermaid-parser.core-5HVl-OYu.js";function S(e,t){return t<e?-1:t>e?1:t>=e?0:NaN}function C(e){return e}var w=h.pie,T={sections:new Map,showData:!1,config:w},E=T.sections,D=T.showData,O=structuredClone(w),k={getConfig:d(()=>structuredClone(O),`getConfig`),clear:d(()=>{E=new Map,D=T.showData,a()},`clear`),setDiagramTitle:g,getDiagramTitle:p,setAccTitle:o,getAccTitle:m,setAccDescription:c,getAccDescription:f,addSection:d(({label:e,value:t})=>{if(t<0)throw Error(`"${e}" has invalid value: ${t}. Negative values are not allowed in pie charts. All slice values must be >= 0.`);E.has(e)||(E.set(e,t),n.debug(`added new section: ${e}, with value: ${t}`))},`addSection`),getSections:d(()=>E,`getSections`),setShowData:d(e=>{D=e},`setShowData`),getShowData:d(()=>D,`getShowData`)},A=d((e,t)=>{b(e,t),t.setShowData(e.showData),e.sections.map(t.addSection)},`populateDb`),u={parse:d(async e=>{let t=await x(`pie`,e);n.debug(t),A(t,k)},`parse`)},M=d(e=>`
  .pieCircle{
    stroke: ${e.pieStrokeColor};
    stroke-width : ${e.pieStrokeWidth};
    opacity : ${e.pieOpacity};
  }
  .pieOuterCircle{
    stroke: ${e.pieOuterStrokeColor};
    stroke-width: ${e.pieOuterStrokeWidth};
    fill: none;
  }
  .pieTitleText {
    text-anchor: middle;
    font-size: ${e.pieTitleTextSize};
    fill: ${e.pieTitleTextColor};
    font-family: ${e.fontFamily};
  }
  .slice {
    font-family: ${e.fontFamily};
    fill: ${e.pieSectionTextColor};
    font-size:${e.pieSectionTextSize};
    // fill: white;
  }
  .legend text {
    fill: ${e.pieLegendTextColor};
    font-family: ${e.fontFamily};
    font-size: ${e.pieLegendTextSize};
  }
`,`getStyles`),N=d(e=>{let t=[...e.values()].reduce((e,t)=>e+t,0),n=[...e.entries()].map(([e,t])=>({label:e,value:t})).filter(e=>e.value/t*100>=1);return function(){var e=C,t=S,n=null,a=i(0),o=i(r),s=i(0);function c(i){var c,l=(i=_(i)).length,j,d,f=0,p=Array(l),m=Array(l),h=+a.apply(this,arguments),g=Math.min(r,Math.max(-r,o.apply(this,arguments)-h)),v,y=Math.min(Math.abs(g)/l,s.apply(this,arguments)),b=y*(g<0?-1:1),x;for(c=0;c<l;++c)(x=m[p[c]=c]=+e(i[c],c,i))>0&&(f+=x);for(t==null?n!=null&&p.sort(function(e,t){return n(i[e],i[t])}):p.sort(function(e,n){return t(m[e],m[n])}),c=0,d=f?(g-l*b)/f:0;c<l;++c,h=v)j=p[c],x=m[j],v=h+(x>0?x*d:0)+b,m[j]={data:i[j],index:c,value:x,startAngle:h,endAngle:v,padAngle:y};return m}return c.value=function(t){return arguments.length?(e=typeof t==`function`?t:i(+t),c):e},c.sortValues=function(e){return arguments.length?(t=e,n=null,c):t},c.sort=function(e){return arguments.length?(n=e,t=null,c):n},c.startAngle=function(e){return arguments.length?(a=typeof e==`function`?e:i(+e),c):a},c.endAngle=function(e){return arguments.length?(o=typeof e==`function`?e:i(+e),c):o},c.padAngle=function(e){return arguments.length?(s=typeof e==`function`?e:i(+e),c):s},c}().value(e=>e.value).sort(null)(n)},`createPieArcs`),P={parser:u,db:k,renderer:{draw:d((r,i,a,o)=>{n.debug(`rendering pie chart
`+r);let c=o.db,d=s(),f=j(c.getConfig(),d.pie),p=l(i),m=p.append(`g`);m.attr(`transform`,`translate(225,225)`);let{themeVariables:h}=d,[g]=t(h.pieOuterStrokeWidth);g??=2;let _=f.textPosition,b=y().innerRadius(0).outerRadius(185),x=y().innerRadius(185*_).outerRadius(185*_);m.append(`circle`).attr(`cx`,0).attr(`cy`,0).attr(`r`,185+g/2).attr(`class`,`pieOuterCircle`);let S=c.getSections(),C=N(S),w=[h.pie1,h.pie2,h.pie3,h.pie4,h.pie5,h.pie6,h.pie7,h.pie8,h.pie9,h.pie10,h.pie11,h.pie12],T=0;S.forEach(e=>{T+=e});let E=C.filter(e=>(e.data.value/T*100).toFixed(0)!==`0`),D=v(w).domain([...S.keys()]);m.selectAll(`mySlices`).data(E).enter().append(`path`).attr(`d`,b).attr(`fill`,e=>D(e.data.label)).attr(`class`,`pieCircle`),m.selectAll(`mySlices`).data(E).enter().append(`text`).text(e=>(e.data.value/T*100).toFixed(0)+`%`).attr(`transform`,e=>`translate(`+x.centroid(e)+`)`).style(`text-anchor`,`middle`).attr(`class`,`slice`);let O=m.append(`text`).text(c.getDiagramTitle()).attr(`x`,0).attr(`y`,-200).attr(`class`,`pieTitleText`),k=[...S.entries()].map(([e,t])=>({label:e,value:t})),A=m.selectAll(`.legend`).data(k).enter().append(`g`).attr(`class`,`legend`).attr(`transform`,(e,t)=>{let n=22*k.length/2;return`translate(216,`+(t*22-n)+`)`});A.append(`rect`).attr(`width`,18).attr(`height`,18).style(`fill`,e=>D(e.label)).style(`stroke`,e=>D(e.label)),A.append(`text`).attr(`x`,22).attr(`y`,14).text(e=>c.getShowData()?`${e.label} [${e.value}]`:e.label);let u=512+Math.max(...A.selectAll(`text`).nodes().map(e=>e?.getBoundingClientRect().width??0)),M=O.node()?.getBoundingClientRect().width??0,P=225-M/2,F=225+M/2,I=Math.min(0,P),L=Math.max(u,F)-I;p.attr(`viewBox`,`${I} 0 ${L} 450`),e(p,450,L,f.useMaxWidth)},`draw`)},styles:M};export{P as diagram};