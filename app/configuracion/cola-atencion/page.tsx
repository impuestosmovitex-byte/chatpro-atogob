'use client';
import {useEffect,useState} from 'react';
import {AppSidebar} from '../../components/AppSidebar';
import styles from '../page.module.css';

type Settings={activeLimit?:number;idleMinutes?:number;requireAttentionTag?:boolean;attentionTags?:string[];areaButtons?:boolean;mode:'fifo'|'recent'|'mixed';prioritizeExpiry:boolean;takeNextEnabled:boolean};
const defaults:Settings={mode:'mixed',prioritizeExpiry:true,takeNextEnabled:true};
export default function QueueSettingsPage(){
 const [settings,setSettings]=useState<Settings>(defaults);
 const [tagText,setTagText]=useState('');
 const [company,setCompany]=useState('Empresa');
 const [loading,setLoading]=useState(true);
 const [loaded,setLoaded]=useState(false);
 const [saving,setSaving]=useState(false);
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');
 useEffect(()=>{let live=true;void (async()=>{
  try{const response=await fetch('/api/settings',{cache:'no-store'});const data=await response.json();
   if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo consultar la configuración.');
   if(live){setSettings(data.configuration?.inboxQueue??defaults);setTagText((data.configuration?.inboxQueue?.attentionTags??['Interesado en comprar','Compra realizada','Pendiente de pago','Seguimiento de venta','Seguimiento de pedido','Cambio o garantía','No interesado','Otros asuntos']).join('\n'));setCompany(data.company?.name??'Empresa');setLoaded(true);}
  }catch(e){if(live)setError(e instanceof Error?e.message:'Error al cargar.');}
  finally{if(live)setLoading(false);}
 })();return()=>{live=false}},[]);
 async function save(){
  setSaving(true);setError('');setNotice('');
  try{const response=await fetch('/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({inboxQueue:{...settings,attentionTags:tagText.split('\n').map(t=>t.trim()).filter(Boolean)}})});
   const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo guardar.');
   setSettings(data.configuration?.inboxQueue??settings);setNotice('Configuración guardada para esta empresa.');
  }catch(e){setError(e instanceof Error?e.message:'Error al guardar.');}finally{setSaving(false);}
 }
 return <main className={styles.shell}><AppSidebar companyName={company}/><section className={styles.workspace}>
 <header className={styles.header}><a href="/configuracion">← Configuración</a><h1>Cola de atención</h1><p>{company} · Prioriza las solicitudes de clientes que esperan respuesta.</p></header>
 {loading?<p>Cargando…</p>:null}{error?<p role="alert" style={{color:'#b42318'}}>{error}</p>:null}{notice?<p role="status">{notice}</p>:null}
 {loaded?<section style={{maxWidth:640,background:'white',border:'1px solid #dfe4ec',borderRadius:12,padding:24,display:'grid',gap:20}}>
 <fieldset style={{border:0,display:'grid',gap:12,padding:0}}><legend style={{fontWeight:700,marginBottom:12}}>Orden de atención</legend>
 {([{value:'mixed',label:'Prioridad y antigüedad (recomendado)'},{value:'fifo',label:'Más antiguos primero (FIFO)'},{value:'recent',label:'Más recientes primero'}] as const).map(option=><label key={option.value} style={{display:'flex',alignItems:'center',gap:8}}><input type="radio" name="queue" checked={settings.mode===option.value} onChange={()=>setSettings(s=>({...s,mode:option.value}))}/>{option.label}</label>)}
 </fieldset>
 <label style={{display:'flex',gap:10,alignItems:'flex-start'}}><input type="checkbox" checked={settings.prioritizeExpiry} onChange={e=>setSettings(s=>({...s,prioritizeExpiry:e.target.checked}))}/>Priorizar chats de WhatsApp con menos de 3 horas antes del vencimiento.</label>
 <label style={{display:'flex',gap:10,alignItems:'flex-start'}}><input type="checkbox" checked={settings.takeNextEnabled} onChange={e=>setSettings(s=>({...s,takeNextEnabled:e.target.checked}))}/>Habilitar «Tomar siguiente conversación» para asesores autorizados.</label>
 <label><input type="checkbox" checked={settings.areaButtons!==false} onChange={e=>setSettings(s=>({...s,areaButtons:e.target.checked}))}/> Mostrar las áreas de atención como botones en WhatsApp cuando el menú sea compatible.</label>
 <label>Máximo de conversaciones activas <input type="number" min={1} max={30} value={settings.activeLimit??5} onChange={e=>setSettings(s=>({...s,activeLimit:Number(e.target.value)}))}/></label>
 <label>Minutos sin respuesta del cliente <input type="number" min={1} max={60} value={settings.idleMinutes??5} onChange={e=>setSettings(s=>({...s,idleMinutes:Number(e.target.value)}))}/></label>
 <label><input type="checkbox" checked={settings.requireAttentionTag!==false} onChange={e=>setSettings(s=>({...s,requireAttentionTag:e.target.checked}))}/> Solicitar etiqueta al terminar la primera intervención.</label>
 <label>Etiquetas de atención (una por línea)<textarea rows={8} style={{display:'block',width:'100%'}} value={tagText} onChange={e=>setTagText(e.target.value)}/></label>
 <p>En prioridad y antigüedad, primero se atienden las ventanas urgentes, luego las esperas de 3 horas o más y después las ventas. Las respuestas de tus propios clientes se abren desde el chat.</p>
 <button type="button" className={styles.openButton} disabled={saving} onClick={()=>void save()}>{saving?'Guardando…':'Guardar configuración'}</button>
 </section>:null}</section></main>;
}
