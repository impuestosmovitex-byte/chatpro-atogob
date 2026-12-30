'use client';
import {useEffect,useState} from 'react';
import {AppSidebar} from '../../components/AppSidebar';
import styles from '../page.module.css';

type Settings={activeLimit?:number;idleMinutes?:number;requireAttentionTag?:boolean;attentionTags?:string[];areaButtons?:boolean;mode:'fifo'|'recent'|'mixed';prioritizeExpiry:boolean;takeNextEnabled:boolean};
const defaults:Settings={mode:'mixed',prioritizeExpiry:true,takeNextEnabled:true};
export default function QueueSettingsPage(){
 const [settings,setSettings]=useState<Settings>(defaults);
 const [catalog,setCatalog]=useState<{id:string;name:string;color:string;isActive:boolean}[]>([]);
 const [catalogReady,setCatalogReady]=useState(false);
 const [canManageTags,setCanManageTags]=useState(false);
 const [tagName,setTagName]=useState('');
 const [tagColor,setTagColor]=useState('green');
 const [tagEditing,setTagEditing]=useState<string|null>(null);
 const [tagBusy,setTagBusy]=useState(false);
 const [tagError,setTagError]=useState('');
 const colors=[['green','Verde'],['yellow','Amarillo'],['red','Rojo'],['blue','Azul'],['purple','Morado'],['orange','Naranja'],['gray','Gris'],['pink','Rosado'],['teal','Turquesa']];
 const [company,setCompany]=useState('Empresa');
 const [loading,setLoading]=useState(true);
 const [loaded,setLoaded]=useState(false);
 const [saving,setSaving]=useState(false);
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');
 useEffect(()=>{let live=true;void (async()=>{
  try{const response=await fetch('/api/settings',{cache:'no-store'});const data=await response.json();
   if(!response.ok||!data.ok)throw new Error(data.error||'No se pudo consultar la configuración.');
   if(live){setSettings(data.configuration?.inboxQueue??defaults);setCompany(data.company?.name??'Empresa');setLoaded(true);}
  }catch(e){if(live)setError(e instanceof Error?e.message:'Error al cargar.');}
  finally{if(live)setLoading(false);}
 })();return()=>{live=false}},[]);
 async function loadCatalog(){
  setTagError('');setCatalogReady(false);
  try{const response=await fetch('/api/contact-tags',{cache:'no-store'});const data=await response.json();
   if(!response.ok||!data.ok)throw new Error(data.message||data.error||'No se pudieron cargar las etiquetas.');
   setCatalog(Array.isArray(data.tags)?data.tags:[]);setCanManageTags(Boolean(data.canManageTags));setCatalogReady(true);
  }catch(e){setTagError(e instanceof Error?e.message:'No se pudieron cargar las etiquetas.');}
 }
 useEffect(()=>{void loadCatalog()},[]);
 async function writeTag(input:{action:'create'|'update';id?:string;name:string;color:string;isActive?:boolean}){
  if(!canManageTags||tagBusy)return;
  setTagBusy(true);setTagError('');
  try{const response=await fetch('/api/contact-tags',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});const data=await response.json();
   if(!response.ok||!data.ok||!data.tag)throw new Error(data.message||data.error||'No se pudo guardar la etiqueta.');
   setCatalog(current=>[...current.filter(t=>t.id!==data.tag.id),data.tag].sort((a,b)=>a.name.localeCompare(b.name,'es')));
   setTagName('');setTagColor('green');setTagEditing(null);
  }catch(e){setTagError(e instanceof Error?e.message:'No se pudo guardar la etiqueta.');}finally{setTagBusy(false);}
 }
 async function save(){
  setSaving(true);setError('');setNotice('');
  try{const response=await fetch('/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({inboxQueue:settings})});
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
 <p>El aviso obligatorio usa el catálogo de etiquetas de la empresa que puedes administrar a continuación.</p>
 <p>En prioridad y antigüedad, primero se atienden las ventanas urgentes, luego las esperas de 3 horas o más y después las ventas. Las respuestas de tus propios clientes se abren desde el chat.</p>
 <button type="button" className={styles.openButton} disabled={saving} onClick={()=>void save()}>{saving?'Guardando…':'Guardar configuración'}</button>
 </section>:null}
 <section style={{maxWidth:640,marginTop:16,background:'white',border:'1px solid #dfe4ec',borderRadius:12,padding:24,display:'grid',gap:12}}>
 <h2>Etiquetas de la empresa</h2>
 <p>Estas son las mismas etiquetas que aparecen en la ficha del cliente y en el aviso de primer contacto. Las inactivas no se ofrecen para nuevos chats.</p>
 {tagError?<p role="alert" style={{color:'#b42318'}}>{tagError}</p>:null}
 {!catalogReady?<button type="button" onClick={()=>void loadCatalog()}>Actualizar catálogo</button>:null}
 {catalogReady&&!catalog.length?<p>Todavía no hay etiquetas. Crea la primera para empezar.</p>:null}
 {catalog.map(tag=><div key={tag.id} style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',borderBottom:'1px solid #e5e7eb',paddingBottom:8}}>
  <strong style={{flex:1,minWidth:120,overflowWrap:'anywhere'}}>{tag.name}</strong><span>{tag.isActive?'Activa':'Inactiva'}</span>
  {canManageTags?<><button type="button" disabled={tagBusy} onClick={()=>{setTagEditing(tag.id);setTagName(tag.name);setTagColor(tag.color)}}>Editar</button><button type="button" disabled={tagBusy} onClick={()=>void writeTag({action:'update',id:tag.id,name:tag.name,color:tag.color,isActive:!tag.isActive})}>{tag.isActive?'Desactivar':'Activar'}</button></>:null}
 </div>)}
 {catalogReady&&canManageTags?<form style={{display:'grid',gap:8}} onSubmit={e=>{e.preventDefault();void writeTag({action:tagEditing?'update':'create',id:tagEditing??undefined,name:tagName.trim(),color:tagColor,isActive:tagEditing?catalog.find(t=>t.id===tagEditing)?.isActive??true:true})}}>
  <label>{tagEditing?'Editar etiqueta':'Nueva etiqueta'}<input style={{display:'block',width:'100%'}} required maxLength={60} value={tagName} onChange={e=>setTagName(e.target.value)} placeholder="Nombre de la etiqueta"/></label>
  <label>Color <select value={tagColor} onChange={e=>setTagColor(e.target.value)}>{colors.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
  <button type="submit" className={styles.openButton} disabled={tagBusy||!tagName.trim()}>{tagBusy?'Guardando…':tagEditing?'Guardar etiqueta':'Crear etiqueta'}</button>
  {tagEditing?<button type="button" disabled={tagBusy} onClick={()=>{setTagEditing(null);setTagName('');setTagColor('green')}}>Cancelar edición</button>:null}
 </form>:null}
 {catalogReady&&!canManageTags?<p>Solo propietarios y administradores pueden administrar las etiquetas.</p>:null}
 </section></section></main>;
}
