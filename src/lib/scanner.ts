import type { Market } from "./types";
const API_MARKETS="/api/markets";
const QUERY="limit=200&active=true&closed=false";
const GAMMA=`https://gamma-api.polymarket.com/markets?${QUERY}`;
const LOCAL_PROXY=`/gamma/markets?${QUERY}`;
const CORS_PROXY=`https://corsproxy.io/?${encodeURIComponent(GAMMA)}`;
const DATA_API=`https://data-api.polymarket.com/markets?${QUERY}`;
type Raw={id:string;question:string;slug:string;category?:string;outcomePrices?:string;eventSlug?:string;events?:{title?:string;slug?:string}[]}
async function fetchJson(url:string):Promise<Raw[]>{const r=await fetch(url);if(!r.ok)throw new Error("API "+r.status);const data=await r.json();if(!Array.isArray(data))throw new Error("API formato");return data}
async function fetchMarkets():Promise<Raw[]>{const urls=[LOCAL_PROXY,CORS_PROXY,DATA_API];let last:unknown;for(const url of urls){try{return await fetchJson(url)}catch(e){last=e}}throw last instanceof Error?last:new Error("No se pudieron cargar los mercados")}
function parse(m:Raw):[number,number]|null{try{if(m.outcomePrices){const p=JSON.parse(m.outcomePrices) as number[];if(p.length>=2)return[Number(p[0]),Number(p[1])]}}catch{}return null}
async function scanClob():Promise<Market[]>{const r=await fetch(API_MARKETS,{cache:"no-store"});if(!r.ok)throw new Error("API "+r.status);const d=await r.json();if(!d||!Array.isArray(d.markets))throw new Error("API formato");const out=d.markets as Market[];out.sort((a,b)=>b.margin-a.margin);return out}
export async function scan():Promise<Market[]>{try{return await scanClob()}catch{}return scanGamma()}
async function scanGamma():Promise<Market[]>{const raw=await fetchMarkets();const out:Market[]=[];for(const m of raw){const p=parse(m);if(!p)continue;const[yes,no]=p;if(yes<=0||no<=0||yes>=1||no>=1)continue;const sum=yes+no;out.push({id:m.id,question:m.question,event:m.events?.[0]?.title||m.eventSlug||"Evento",category:m.category||"General",yesAsk:yes,noAsk:no,sum,margin:(1-sum)*100,url:`https://polymarket.com/event/${m.eventSlug||m.slug}`,updatedAt:Date.now()})}out.sort((a,b)=>b.margin-a.margin);return out}
