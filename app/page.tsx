"use client";

import { AppSidebar } from "./components/AppSidebar";
import { requiresAttentionTagOnExit, type AttentionVisit } from "./lib/attention-tag-exit";
import { classifyAttention, effectivePendingCount, needsAdvisorQueue } from "./lib/inbox-attention";
import { FormEvent, useEffect, useMemo, useState, useRef } from "react";

type AttentionStatus = "ai" | "waiting" | "human" | "closed";

type Contact = {
  id: string;
  phone: string;
  displayName: string | null;
  primaryChannel: "whatsapp" | "instagram" | "messenger" | "manual";
  tags: string[];
  notes: string;
};

type ContactTagDefinition = {
  id: string;
  companyId: string;
  name: string;
  color: string;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
};

const CONTACT_TAG_COLORS = [
  "green",
  "yellow",
  "red",
  "blue",
  "purple",
  "orange",
  "gray",
  "pink",
  "teal",
] as const;

type InboxMessage = {
  id: string | null;
  sessionId: string;
  message: string;
  sender: string;
  authorType: "customer" | "ai" | "advisor";
  messageType: "text" | "audio" | "image" | "video" | "document" | "location";
  messageMetadata?: Record<string, unknown> | null;
  mediaMimeType: string | null;
  mediaStoragePath?: string | null;
  mediaVoice: boolean;
  providerMessageId?: string | null;
  deliveryStatus?: string | null;
  providerError?: string | null;
  replyToProviderMessageId?: string | null;
  replyToMessage?: string | null;
  messageSource?: string | null;
  sourceName?: string | null;
  createdAt: string | null;
};

type ConversationSession = {
  id: string;
  companyId: string;
  customerPhone: string;
  stage: string;
  context: Record<string, unknown>;
  lastMessageAt: string;
  lastCustomerMessageAt?: string | null;
  pendingCount: number;
  pendingSince: string | null;
  queueWaitSince?: string | null;
  queueUrgent?: boolean;
  queueRank?: number | null;
  attentionStatus: AttentionStatus;
  assignedToUserId: string | null;
  assignedToName: string | null;
  takenAt: string | null;
  closedAt: string | null;
  takeAvailable?: boolean;
  takeBlockedReason?: string | null;
  restricted?: boolean;
};

type InboxSession = ConversationSession & {
  contact?: Contact | null;
  lastMessage: InboxMessage | null;
};

type QuickReply = {
  id: string;
  shortcut: string;
  title: string;
  body: string;
  category: string;
  isActive: boolean;
};

type WhatsappTemplate = {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  components: unknown[];
};

type WhatsappTemplateBinding = {
  id: string;
  eventKey: string;
  templateId: string | null;
  enabled: boolean;
  variableMapping: Record<string, unknown>;
};

type WhatsappTemplateEvent = {
  key: string;
  label: string;
};

type WhatsappTemplatesResponse = {
  ok?: boolean;
  error?: string;
  templates?: WhatsappTemplate[];
  bindings?: WhatsappTemplateBinding[];
  eventDefinitions?: WhatsappTemplateEvent[];
};

type PreparedWhatsappTemplate = {
  sessionId: string;
  templateId: string;
  name: string;
  language: string;
  variables: Record<string, string>;
  preview: string;
  usageLabels: string[];
};

type StorefrontResponse = {
  ok?: boolean;
  error?: string;
  storefrontUrl?: string;
};

type AdvisorStatus = "available" | "busy" | "away" | "offline";
type CurrentUser = {
  userId: string;
  companyName: string;
  fullName: string;
  roleName: string;
};
type AdvisorPresence = {
  status: AdvisorStatus;
  lastSeenAt?: string | null;
  statusChangedAt?: string | null;
};
type AdvisorPresenceResponse = {
  ok?: boolean;
  error?: string;
  advisor?: AdvisorPresence;
  assignedPendingCount?: number;
};
type TransferTarget = {
  userId: string;
  fullName: string;
  roleName: string;
};
type TransferTargetsResponse = {
  ok?: boolean;
  error?: string;
  targets?: TransferTarget[];
};

type AdvisorFilterOption = {
  userId: string;
  fullName: string;
};
const advisorStatusLabel: Record<AdvisorStatus, string> = {
  available: "Disponible",
  busy: "Ocupado",
  away: "Ausente",
  offline: "Desconectado",
};


type ConversationCategory = 'all' | 'sales' | 'service' | 'other' | 'unclassified';

type ConversationChannel =
  | "whatsapp"
  | "instagram"
  | "messenger";

type ConnectedChannel = {
  id: string;
  channel: ConversationChannel;
  label: string;
};

type ConnectedChannelsResponse = {
  ok?: boolean;
  error?: string;
  channels?: ConnectedChannel[];
};

function conversationAreaName(
  session: ConversationSession,
): string {
  const rawArea = session.context?.service_area;

  if (
    !rawArea ||
    typeof rawArea !== 'object' ||
    Array.isArray(rawArea)
  ) {
    return '';
  }

  const area = rawArea as Record<string, unknown>;

  return typeof area.name === 'string'
    ? area.name.trim()
    : '';
}

function conversationCategory(
  session: ConversationSession,
): Exclude<ConversationCategory, 'all'> {
  const storedCategory =
    session.context?.conversation_category;

  if (storedCategory === 'other') return 'other';
  if (storedCategory === 'sales') {
    return 'sales';
  }

  if (storedCategory === 'service') {
    return 'service';
  }

  const areaName = conversationAreaName(session)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (
    (areaName.includes('venta') && !areaName.includes('postventa')) ||
    areaName.includes('comercial')
  ) {
    return 'sales';
  }

  if (
    areaName.includes('servicio') ||
    areaName.includes('soporte') ||
    areaName.includes('pedido') ||
    areaName.includes('postventa')
  ) {
    return 'service';
  }

  return 'unclassified';
}

function conversationCategoryLabel(
  session: ConversationSession,
): string {
  const category = conversationCategory(session);

  if (category === 'other') return 'Otros';
  if (category === 'sales') return 'Ventas';
  if (category === 'service') return 'Servicio';

  const areaName = conversationAreaName(session);
  return areaName || 'Sin clasificar';
}

type InboxConversation = {
  company: { id: string; slug: string; name: string };
  session: ConversationSession;
  contact?: Contact | null;
  messages: InboxMessage[];
  historyRestricted?: boolean;
};

type QueueSettings={activeLimit:number;idleMinutes:number;requireAttentionTag:boolean;attentionTags:string[];mode:'fifo'|'recent'|'mixed';prioritizeExpiry:boolean;takeNextEnabled:boolean};
const defaultQueueSettings:QueueSettings={activeLimit:5,idleMinutes:5,requireAttentionTag:true,attentionTags:['Interesado en comprar','Compra realizada','Pendiente de pago','Seguimiento de venta','Seguimiento de pedido','Cambio o garantía','No interesado','Otros asuntos'],mode:'mixed',prioritizeExpiry:true,takeNextEnabled:true};
function queueWaitingSince(session:ConversationSession):string|null{
  if(session.restricted || session.context?.read_only_automation===true) return null;
  if(session.attentionStatus==='waiting'&&!session.assignedToUserId) return session.queueWaitSince||session.pendingSince||session.lastCustomerMessageAt||session.lastMessageAt;
  if(session.pendingCount>0) return session.queueWaitSince||session.pendingSince||session.lastCustomerMessageAt||session.lastMessageAt;
  return null;
}
function waitLabel(value:string){
  const elapsed=Math.max(0,Math.floor((Date.now()-Date.parse(value))/60000));
  if(!Number.isFinite(elapsed)) return '';
  if(elapsed>=1440)return Math.floor(elapsed/1440)+' d '+Math.floor(elapsed%1440/60)+' h';
  return elapsed>=60?`${Math.floor(elapsed/60)} h ${elapsed%60} min`:`${elapsed} min`;
}
type ReplyAlert={id:string;at:string};
type WorkRow={session_id:string;channel:string;work_state:'active'|'waiting_customer'|'pending';last_customer_at:string|null;reply_at:string|null;attention_tag:string|null};
type InboxViewScope = { own: boolean; team: boolean; ai: boolean; waiting: boolean };
type InboxOrder = 'company' | 'recent' | 'oldest' | 'expiry';
const inboxOrderLabels: Record<InboxOrder,string> = { company: 'Prioridad de la empresa', recent: 'Más recientes', oldest: 'Más antiguos', expiry: 'Próximos a vencer' };
type ApiList = {
  viewScope?: InboxViewScope;
  workload?:WorkRow[]|null;
  personalReplies?:ReplyAlert[];
  queueSettings?: QueueSettings;
  canTakeNext?: boolean;

  ok: boolean;
  error?: string;
  company?: { id: string; slug: string; name: string };
  sessions?: InboxSession[];
  hasMore?: boolean;
  nextOffset?: number;
  pendingTotal?: number;
};

type ApiConversation = {
  ok: boolean;
  error?: string;
  message?: string;
  company?: InboxConversation["company"];
  session?: ConversationSession;
  messages?: InboxMessage[];
  conversation?: InboxConversation;
  contact?: Contact | null;
  historyRestricted?: boolean;
};

const statusLabel: Record<AttentionStatus, string> = {
  ai: "IA atendiendo",
  waiting: "Pendiente de asesor",
  human: "Tomado por asesor",
  closed: "Finalizado",
};

const filters: Array<{
  value: "all" | "waiting" | "ai";
  label: string;
}> = [
  { value: "ai", label: "IA atendiendo" },
  { value: "waiting", label: "Pendientes" },
  { value: "all", label: "Todos" },
];

function formatDate(value: string | null) {
  if (!value) return "";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "";

  return new Intl.DateTimeFormat("es-CO", {
    hour: "numeric",
    minute: "2-digit",
    day: "2-digit",
    month: "short",
  }).format(date);
}

function readHandoff(context: Record<string, unknown>) {
  const raw =
    context.handoff &&
    typeof context.handoff === "object" &&
    !Array.isArray(context.handoff)
      ? (context.handoff as Record<string, unknown>)
      : null;

  if (!raw) return null;

  const reason =
    typeof raw.reason === "string" ? raw.reason.trim() : "";
  const summary =
    typeof raw.summary === "string" ? raw.summary.trim() : "";
  const areaName =
    typeof raw.area_name === "string" ? raw.area_name.trim() : "";
  const status =
    typeof raw.status === "string" ? raw.status.trim() : "";

  if (!reason && !summary) return null;

  return {
    reason,
    summary,
    areaName,
    status,
  };
}

function formatMoney(value: unknown) {
  const amount = Number(value);

  if (!Number.isFinite(amount)) return "Sin total";

  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    maximumFractionDigits: 0,
  }).format(amount);
}

function customerLabel(phone: string, contact?: Contact | null) {
  return (
    contact?.displayName?.trim() ||
    (phone ? `Cliente ${phone}` : "Cliente sin número")
  );
}

function customerProfilePictureUrl(
  session?: ConversationSession | null,
) {
  if (!session?.context || typeof session.context !== "object") {
    return "";
  }

  const value = session.context.profilePictureUrl;

  return typeof value === "string" ? value.trim() : "";
}

function customerChannel(
  session?: ConversationSession | null,
  contact?: Contact | null,
): "whatsapp" | "messenger" | "instagram" | "manual" {
  const contextChannel =
    session?.context && typeof session.context === "object"
      ? session.context.channel
      : null;

  if (
    contextChannel === "messenger" ||
    contextChannel === "instagram" ||
    contextChannel === "whatsapp"
  ) {
    return contextChannel;
  }

  if (
    contact?.primaryChannel === "messenger" ||
    contact?.primaryChannel === "instagram" ||
    contact?.primaryChannel === "whatsapp" ||
    contact?.primaryChannel === "manual"
  ) {
    return contact.primaryChannel;
  }

  return "whatsapp";
}

function matchesInboxFilter(
  session: ConversationSession,
  filter: "all" | AttentionStatus,
  advisorUserId = "",
) {
  if (filter === "waiting") {
    return needsAdvisorQueue(session) || (session.restricted === true && session.takeAvailable === true && session.attentionStatus === 'waiting');
  }
  if (filter === "human") {
    return session.attentionStatus === "human" &&
      (!advisorUserId || session.assignedToUserId === advisorUserId);
  }
  return filter === "all" || session.attentionStatus === filter;
}

function customerServiceWindow(
  session: ConversationSession,
  contact: Contact | null | undefined,
  now: number,
): { tone: "expired" | "expiring"; label: string; detail: string } | null {
  if (session.attentionStatus === "closed" || session.restricted ||
      session.context?.read_only_automation === true ||
      session.context?.internal_test === true) return null;
  const channel = customerChannel(session, contact);
  if (channel === "manual" || !session.lastCustomerMessageAt) return null;
  const lastInbound = Date.parse(session.lastCustomerMessageAt);
  if (!Number.isFinite(lastInbound)) return null;

  const remaining = lastInbound + 24 * 60 * 60 * 1000 - now;
  if (remaining <= 0) {
    return {
      tone: "expired",
      label: channel === "whatsapp" ? "Vencida · plantilla" : "Ventana vencida",
      detail: channel === "whatsapp"
        ? "Ventana de 24 h vencida. Para volver a escribir, usa una plantilla de WhatsApp aprobada."
        : "Ventana de 24 h vencida. Revisa las opciones de respuesta permitidas por este canal.",
    };
  }
  if (remaining > 3 * 60 * 60 * 1000) return null;

  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const time = hours ? `${hours} h${rest ? ` ${rest} min` : ""}` : `${minutes} min`;
  return {
    tone: "expiring",
    label: `Vence en ${time}`,
    detail: `Quedan ${time} para que venza la ventana de atención de 24 h. Responde antes de que cierre.`,
  };
}

function customerChannelLabel(
  session?: ConversationSession | null,
  contact?: Contact | null,
) {
  const channel = customerChannel(session, contact);

  if (channel === "instagram") return "Instagram";
  if (channel === "messenger") return "Messenger";
  if (channel === "manual") return "Contacto";
  return "WhatsApp";
}

function customerInitials(phone: string, contact?: Contact | null) {
  const name = contact?.displayName?.trim();

  if (name) {
    const words = name
      .split(/\s+/)
      .map((word) => word.trim())
      .filter(Boolean);

    if (words.length >= 2) {
      return `${words[0][0]}${words[1][0]}`.toUpperCase();
    }

    if (words.length === 1) {
      return words[0].slice(0, 2).toUpperCase();
    }
  }

  const phoneDigits = phone.replace(/\D/g, "");

  return phoneDigits.slice(-2) || "CP";
}

function compactTransferText(
  value: unknown,
  fallback: string,
  maxLength: number,
) {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

  if (!text) return fallback;
  if (text.length <= maxLength) return text;

  return `${text.slice(0, Math.max(1, maxLength - 1)).trim()}…`;
}

function templateObjectList(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];

  return value.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === "object" && !Array.isArray(item),
  );
}

function whatsappTemplateVisibleText(template: WhatsappTemplate): string {
  const sections: string[] = [];

  for (const component of templateObjectList(template.components)) {
    const type =
      typeof component.type === "string"
        ? component.type.trim().toUpperCase()
        : "";
    const text =
      typeof component.text === "string" ? component.text.trim() : "";

    if (text && ["HEADER", "BODY", "FOOTER"].includes(type)) {
      sections.push(text);
    }

    if (type === "BUTTONS") {
      const buttons = templateObjectList(component.buttons)
        .map((button) =>
          typeof button.text === "string" ? button.text.trim() : "",
        )
        .filter(Boolean);

      if (buttons.length) {
        sections.push(buttons.map((button) => `[Botón: ${button}]`).join("\n"));
      }
    }
  }

  return (
    sections.join("\n\n") ||
    "Esta plantilla no contiene texto visible para previsualizar."
  );
}

function whatsappTemplateVariableKeys(template: WhatsappTemplate): string[] {
  const keys = new Set<string>();
  const sources = [whatsappTemplateVisibleText(template)];
  const expression = /\{\{\s*([^{}]+?)\s*\}\}/g;

  for (const component of templateObjectList(template.components)) {
    if (typeof component.text === "string" && component.text.trim()) {
      sources.push(component.text);
    }

    for (const button of templateObjectList(component.buttons)) {
      if (typeof button.url === "string" && button.url.trim()) {
        sources.push(button.url);
      }
    }
  }

  for (const source of sources) {
    for (const match of source.matchAll(expression)) {
      const key = match[1]?.trim();

      if (key) keys.add(key);
    }
  }

  return [...keys].sort((left, right) => {
    const leftNumber = Number(left);
    const rightNumber = Number(right);

    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
      return leftNumber - rightNumber;
    }

    return left.localeCompare(right, "es");
  });
}

function renderWhatsappTemplatePreview(
  template: WhatsappTemplate,
  variables: Record<string, string>,
): string {
  let preview = whatsappTemplateVisibleText(template);

  for (const key of whatsappTemplateVariableKeys(template)) {
    const replacement = variables[key]?.trim() || `[Variable ${key}]`;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    preview = preview.replace(
      new RegExp(`\\{\\{\\s*${escaped}\\s*\\}\\}`, "g"),
      replacement,
    );
  }

  return preview;
}

function whatsappTemplateUsageLabels(
  templateId: string,
  bindings: WhatsappTemplateBinding[],
  events: WhatsappTemplateEvent[],
): string[] {
  const eventNames = new Map(events.map((event) => [event.key, event.label]));

  return bindings
    .filter((binding) => binding.templateId === templateId)
    .map((binding) => {
      const label = eventNames.get(binding.eventKey) || binding.eventKey;

      return binding.enabled ? label : `${label} · pausada`;
    });
}

function getCart(context: Record<string, unknown>) {
  const value = context.cart;

  if (!Array.isArray(value)) return [] as Array<Record<string, unknown>>;

  return value.filter(
    (line): line is Record<string, unknown> =>
      Boolean(line) && typeof line === "object" && !Array.isArray(line),
  );
}

function ImageMessageViewer({ item }: { item: InboxMessage }) {
  const [source, setSource] = useState("");
  const [loading, setLoading] = useState(true);
  const [imageError, setImageError] = useState("");
  const [viewerOpen, setViewerOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";

    async function loadImage() {
      if (!item.id) {
        setImageError("La imagen no tiene identificador.");
        setLoading(false);
        return;
      }

      try {
        setLoading(true);
        setImageError("");

        const response = await fetch(
          `/api/inbox/media?sessionId=${encodeURIComponent(
            item.sessionId,
          )}&messageId=${encodeURIComponent(item.id)}`,
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok) {
          const contentType = response.headers.get("content-type") ?? "";
          let detail = "No se pudo cargar la imagen.";

          if (contentType.includes("application/json")) {
            const data = (await response.json()) as {
              error?: string;
              message?: string;
            };
            detail = data.error || data.message || detail;
          } else {
            detail = (await response.text()) || detail;
          }

          throw new Error(detail);
        }

        const blob = await response.blob();

        if (!blob.size) {
          throw new Error("La imagen recibida está vacía.");
        }

        objectUrl = URL.createObjectURL(blob);
        setSource(objectUrl);
      } catch (error) {
        if (controller.signal.aborted) return;

        setImageError(
          error instanceof Error
            ? error.message
            : "No se pudo cargar la imagen.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void loadImage();

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item.id, item.sessionId]);

  useEffect(() => {
    if (!viewerOpen) {
      return;
    }

    const previousOverflow = document.body.style.overflow;

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setViewerOpen(false);
      }
    };

    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [viewerOpen]);

  if (loading) {
    return <small className="wa-image-loading">Cargando imagen…</small>;
  }

  if (imageError || !source) {
    return (
      <small className="wa-image-error">
        {imageError || "Imagen no disponible."}
      </small>
    );
  }

  return (
    <>
      <button
        type="button"
        className="wa-image-link"
        onClick={() => setViewerOpen(true)}
        aria-label="Ampliar imagen"
        title="Ampliar imagen"
      >
        <img
          className="wa-image-message"
          src={source}
          alt={item.message || "Imagen enviada por el cliente"}
        />
      </button>

      {viewerOpen ? (
        <div
          className="wa-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Imagen ampliada"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setViewerOpen(false);
            }
          }}
        >
          <div className="wa-image-lightbox-content">
            <button
              type="button"
              className="wa-image-lightbox-close"
              onClick={() => setViewerOpen(false)}
              aria-label="Cerrar imagen"
              title="Cerrar"
            >
              ×
            </button>

            <img
              src={source}
              alt={item.message || "Imagen enviada por el cliente"}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

function AudioMessagePlayer({ item }: { item: InboxMessage }) {
  const [source, setSource] = useState("");
  const [loading, setLoading] = useState(true);
  const [playbackError, setPlaybackError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";

    async function loadAudio() {
      if (!item.id) {
        setPlaybackError("El audio no tiene identificador.");
        setLoading(false);
        return;
      }

      try {
        setLoading(true);
        setPlaybackError("");

        const response = await fetch(
          `/api/inbox/media?sessionId=${encodeURIComponent(
            item.sessionId,
          )}&messageId=${encodeURIComponent(item.id)}`,
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok) {
          const contentType = response.headers.get("content-type") ?? "";
          let detail = "No se pudo cargar el audio.";

          if (contentType.includes("application/json")) {
            const data = (await response.json()) as {
              error?: string;
              message?: string;
            };
            detail = data.error || data.message || detail;
          } else {
            detail = (await response.text()) || detail;
          }

          throw new Error(detail);
        }

        const blob = await response.blob();

        if (!blob.size) {
          throw new Error("El audio recibido está vacío.");
        }

        objectUrl = URL.createObjectURL(blob);
        setSource(objectUrl);
      } catch (error) {
        if (controller.signal.aborted) return;

        setPlaybackError(
          error instanceof Error
            ? error.message
            : "No se pudo cargar el audio.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void loadAudio();

    return () => {
      controller.abort();

      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [item.id, item.sessionId]);

  return (
    <div className="wa-audio-message">
      {loading ? (
        <span className="wa-audio-loading">Cargando audio…</span>
      ) : playbackError ? (
        <span className="wa-audio-error">{playbackError}</span>
      ) : (
        <audio
          controls
          preload="metadata"
          src={source}
          onError={() =>
            setPlaybackError("El navegador no pudo reproducir este audio.")
          }
        >
          Tu navegador no permite reproducir este audio.
        </audio>
      )}
      <small>
        {item.authorType === "customer" ? "Audio del cliente" : "Audio enviado"}
      </small>
    </div>
  );
}


function FileMessageViewer({ item }: { item: InboxMessage }) {
  const [source, setSource] = useState("");
  const [loading, setLoading] = useState(true);
  const [mediaError, setMediaError] = useState("");
  const [viewerOpen, setViewerOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = "";

    async function loadMedia() {
      if (!item.id) {
        setMediaError("El archivo no tiene identificador.");
        setLoading(false);
        return;
      }

      try {
        setLoading(true);
        setMediaError("");

        const response = await fetch(
          `/api/inbox/media?sessionId=${encodeURIComponent(
            item.sessionId,
          )}&messageId=${encodeURIComponent(item.id)}`,
          {
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (!response.ok) {
          const contentType =
            response.headers.get("content-type") ?? "";

          let detail = "No se pudo cargar el archivo.";

          if (contentType.includes("application/json")) {
            const data = (await response.json()) as {
              error?: string;
              message?: string;
            };

            detail = data.error || data.message || detail;
          } else {
            detail = (await response.text()) || detail;
          }

          throw new Error(detail);
        }

        const blob = await response.blob();

        if (!blob.size) {
          throw new Error("El archivo recibido está vacío.");
        }

        objectUrl = URL.createObjectURL(blob);
        setSource(objectUrl);
      } catch (error) {
        if (controller.signal.aborted) return;

        setMediaError(
          error instanceof Error
            ? error.message
            : "No se pudo cargar el archivo.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void loadMedia();

    return () => {
      controller.abort();

      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [item.id, item.sessionId]);

  useEffect(() => {
    if (!viewerOpen || item.messageType !== "video") {
      return;
    }

    const previousOverflow = document.body.style.overflow;

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setViewerOpen(false);
      }
    };

    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", closeOnEscape);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [viewerOpen, item.messageType]);

  if (loading) {
    return (
      <small className="wa-file-loading">
        Cargando archivo…
      </small>
    );
  }

  if (mediaError || !source) {
    return (
      <small className="wa-file-error">
        {mediaError || "Archivo no disponible."}
      </small>
    );
  }

  if (item.messageType === "video") {
    return (
      <>
        <button
          type="button"
          className="wa-video-link"
          onClick={() => setViewerOpen(true)}
          aria-label="Abrir video"
          title="Abrir video"
        >
          <video
            className="wa-video-message"
            preload="metadata"
            src={source}
            muted
            playsInline
          >
            Tu navegador no puede reproducir este video.
          </video>

          <span className="wa-video-play" aria-hidden="true">
            ▶
          </span>
        </button>

        {viewerOpen ? (
          <div
            className="wa-image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="Video ampliado"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                setViewerOpen(false);
              }
            }}
          >
            <div className="wa-image-lightbox-content wa-video-lightbox-content">
              <button
                type="button"
                className="wa-image-lightbox-close"
                onClick={() => setViewerOpen(false)}
                aria-label="Cerrar video"
                title="Cerrar"
              >
                ×
              </button>

              <video
                className="wa-video-lightbox-player"
                controls
                autoPlay
                playsInline
                src={source}
              >
                Tu navegador no puede reproducir este video.
              </video>
            </div>
          </div>
        ) : null}
      </>
    );
  }

  const cleanName =
    item.message
      ?.replace(/^📎\s*(Documento|Archivo)\s*(recibido|enviado)?:?\s*/i, "")
      .replace(/\.$/, "")
      .trim() || "Documento";

  return (
    <a
      className="wa-document-message"
      href={source}
      target="_blank"
      rel="noreferrer"
    >
      <span className="wa-document-icon" aria-hidden="true">
        📄
      </span>

      <span className="wa-document-info">
        <strong>{cleanName}</strong>
        <small>
          {item.mediaMimeType || "Documento"}
        </small>
      </span>

      <span className="wa-document-open">
        Abrir
      </span>
    </a>
  );
}

function LocationMessageViewer({ item }: { item: InboxMessage }) {
  const metadata =
    item.messageMetadata &&
    typeof item.messageMetadata === "object" &&
    !Array.isArray(item.messageMetadata)
      ? item.messageMetadata
      : {};

  const latitude =
    typeof metadata.latitude === "number"
      ? metadata.latitude
      : typeof metadata.latitude === "string"
        ? Number(metadata.latitude)
        : NaN;

  const longitude =
    typeof metadata.longitude === "number"
      ? metadata.longitude
      : typeof metadata.longitude === "string"
        ? Number(metadata.longitude)
        : NaN;

  const name =
    typeof metadata.name === "string" && metadata.name.trim()
      ? metadata.name.trim()
      : "Ubicación compartida";

  const address =
    typeof metadata.address === "string" && metadata.address.trim()
      ? metadata.address.trim()
      : "";

  const hasCoordinates =
    Number.isFinite(latitude) && Number.isFinite(longitude);

  const mapUrl = hasCoordinates
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        `${latitude},${longitude}`,
      )}`
    : "";

  return (
    <div
      style={{
        display: "grid",
        gap: 8,
        padding: 12,
        borderRadius: 12,
        background: "rgba(0, 0, 0, 0.04)",
        minWidth: 220,
      }}
    >
      <div
        style={{
          display: "flex",
          gap: 10,
          alignItems: "flex-start",
        }}
      >
        <span aria-hidden="true" style={{ fontSize: 24 }}>
          📍
        </span>

        <div style={{ display: "grid", gap: 2 }}>
          <strong>{name}</strong>
          {address ? <small>{address}</small> : null}
        </div>
      </div>

      {mapUrl ? (
        <a
          href={mapUrl}
          target="_blank"
          rel="noreferrer"
          style={{ fontWeight: 600 }}
        >
          Abrir mapa
        </a>
      ) : (
        <small>Coordenadas no disponibles.</small>
      )}
    </div>
  );
}

export default function Home() {
  const [canTestAgent, setCanTestAgent] = useState(false);
  const [canOpenStorefront, setCanOpenStorefront] = useState(false);
  const [canManageClients, setCanManageClients] = useState(false);
  const [canSendAudio, setCanSendAudio] = useState(false);
  const [canSendTemplates, setCanSendTemplates] = useState(false);
  const [canUseQuickReplies, setCanUseQuickReplies] = useState(false);
  const [canSendMedia, setCanSendMedia] = useState(false);
  const [connectedChannels, setConnectedChannels] = useState<
    ConnectedChannel[]
  >([]);
  const [channelFilter, setChannelFilter] =
    useState<ConversationChannel | "all">("all");
  const [filter, setFilter] = useState<"all" | AttentionStatus>("all");
  const [advisorFilter, setAdvisorFilter] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [categoryFilter, setCategoryFilter] =
    useState<ConversationCategory>('all');
  const [viewScope,setViewScope]=useState<InboxViewScope>({own:false,team:false,ai:false,waiting:false});
  const [advisorFilters, setAdvisorFilters] = useState<AdvisorFilterOption[]>([]);
  const [mobileSearch, setMobileSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  const [sessions, setSessions] = useState<InboxSession[]>([]);
  const [windowNow, setWindowNow] = useState(() => Date.now());
  useEffect(() => {
    const refreshClock = () => setWindowNow(Date.now());
    const timer = window.setInterval(refreshClock, 30_000);
    window.addEventListener("focus", refreshClock);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshClock);
    };
  }, []);
  const [hasMoreSessions, setHasMoreSessions] = useState(false);
  const [nextSessionsOffset, setNextSessionsOffset] = useState(0);
  const [loadingMoreSessions, setLoadingMoreSessions] = useState(false);
  const [selected, setSelected] = useState<InboxConversation | null>(null);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [presence, setPresence] = useState<AdvisorPresence | null>(null);
  const [presenceLoading, setPresenceLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templateSending, setTemplateSending] = useState(false);
  const [templateError, setTemplateError] = useState("");
  const [whatsappTemplates, setWhatsappTemplates] = useState<
    WhatsappTemplate[]
  >([]);
  const [whatsappTemplateBindings, setWhatsappTemplateBindings] = useState<
    WhatsappTemplateBinding[]
  >([]);
  const [whatsappTemplateEvents, setWhatsappTemplateEvents] = useState<
    WhatsappTemplateEvent[]
  >([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [templateVariables, setTemplateVariables] = useState<
    Record<string, string>
  >({});
  const [preparedTemplate, setPreparedTemplate] =
    useState<PreparedWhatsappTemplate | null>(null);

  const [quickReplyOpen, setQuickReplyOpen] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingChat, setLoadingChat] = useState(false);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [openingSessionId, setOpeningSessionId] = useState("");
  const [actionLoading, setActionLoading] = useState(false);
  const [queueSettings,setQueueSettings]=useState<QueueSettings>(defaultQueueSettings);
  const [canTakeNext,setCanTakeNext]=useState(false);
  const [workload,setWorkload]=useState<WorkRow[]>([]);
  const workloadRef=useRef<WorkRow[]>([]);
  const [workTab,setWorkTab]=useState<'active'|'waiting_customer'|'pending'|'mine'|'all'>('all');
  const [attentionFilter,setAttentionFilter]=useState('');
  const [closeDialog,setCloseDialog]=useState<{sessionId:string;name:string;lastMessageAt:string}|null>(null);
  const [closeOutcome,setCloseOutcome]=useState('');
  const [closeTag,setCloseTag]=useState('');
  const [closeCatalog,setCloseCatalog]=useState<ContactTagDefinition[]|null>(null);
  const [closeCatalogError,setCloseCatalogError]=useState(false);
  const closeResolver=useRef<((v:{result:string;tag:string;lastMessageAt:string}|null)=>void)|null>(null);
  const [advancingAfterClose,setAdvancingAfterClose]=useState(false);
  const [waitingForNext,setWaitingForNext]=useState(false);
  useEffect(()=>{
    if(!waitingForNext||actionLoading||takingNextRef.current)return;
    const next=workload.find(r=>r.work_state==='active');
    if(!next)return;
    takingNextRef.current=true;
    void openConversation(next.session_id,false,'',true).then(opened=>{if(opened)setWaitingForNext(false);}).finally(()=>{takingNextRef.current=false;});
  },[waitingForNext,workload,actionLoading]);
  const [tagDialog,setTagDialog]=useState<{sessionId:string;name:string}|null>(null);
  const [tagChoice,setTagChoice]=useState('');
  const [tagBusy,setTagBusy]=useState(false);
  const [tagCatalogLoading,setTagCatalogLoading]=useState(false);
  const [tagCatalogReady,setTagCatalogReady]=useState(false);
  const [tagError,setTagError]=useState('');
  const savedTags=useRef<Record<string,string>>({});
  const attentionVisitRef=useRef<AttentionVisit|null>(null);
  const tagResolver=useRef<((value:boolean)=>void)|null>(null);
  const [takingNext,setTakingNext]=useState(false);
  const [replies,setReplies]=useState<ReplyAlert[]>([]);
  const replyFloor=useRef(Date.now()-15*60_000);
  const openedReplies=useRef(new Map<string,number>());
  const [queueNote,setQueueNote]=useState('');
  const [showOrder,setShowOrder]=useState(false);
  useEffect(()=>{if(!queueNote)return;const timer=setTimeout(()=>setQueueNote(''),4200);return()=>clearTimeout(timer)},[queueNote]);
  const takingNextRef=useRef(false);
  const [allOrder,setAllOrder]=useState<InboxOrder>('company');

  const [transferOpen, setTransferOpen] = useState(false);
  const [transferLoading, setTransferLoading] = useState(false);
  const [transferTargets, setTransferTargets] = useState<TransferTarget[]>([]);
  const [transferTargetUserId, setTransferTargetUserId] = useState("");
  const [internalTestLoading, setInternalTestLoading] = useState(false);
  const [error, setError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const [contactName, setContactName] = useState("");
  const [contactTags, setContactTags] = useState("");
  const [contactNotes, setContactNotes] = useState("");
  const [tagDefinitions, setTagDefinitions] = useState<ContactTagDefinition[]>([]);
  const [canManageTags, setCanManageTags] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [editingTagId, setEditingTagId] = useState("");
  const [editingTagName, setEditingTagName] = useState("");
  const [editingTagColor, setEditingTagColor] = useState("green");
  const [newTagName, setNewTagName] = useState("");
  const [newTagColor, setNewTagColor] = useState("green");
  const [tagSaving, setTagSaving] = useState(false);
  const [contactSaving, setContactSaving] = useState(false);
  const [storefrontUrl, setStorefrontUrl] = useState("");
  const [storefrontLoading, setStorefrontLoading] = useState(false);
  const [storefrontError, setStorefrontError] = useState("");
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState("");
  const [audioSending, setAudioSending] = useState(false);
  const [imageFiles, setImageFiles] = useState<File[]>([]);
  const [imagePreviewUrls, setImagePreviewUrls] = useState<string[]>([]);
  const [imageSending, setImageSending] = useState(false);
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [attachmentSending, setAttachmentSending] = useState(false);
  const [draggingFile, setDraggingFile] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // Keep global drag handlers bound to the latest image queue and permissions.
  const selectMediaFilesRef = useRef<
    (files?: FileList | File[] | null) => void
  >(() => undefined);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const conversationRequestRef = useRef(0);
  const silentConversationRequestRef = useRef(0);
  const silentConversationBusyRef = useRef(false);
  const openingSessionIdRef = useRef("");
  const manualConversationAbortRef = useRef<AbortController | null>(null);
  const listRequestRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const nextSessionsOffsetRef = useRef(0);
  const pendingSessionsTotalRef = useRef(0);
  const activeSessionIdRef = useRef("");
  const conversationDraftsRef = useRef<Record<string, string>>({});
  const loadingOlderMessagesRef = useRef(false);
  const preserveScrollOnPrependRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const autoScrollSessionRef = useRef("");

  useEffect(() => {
    if (!canTestAgent) {
      return;
    }

    const params = new URLSearchParams(window.location.search);

    if (params.get("testAgent") !== "1") {
      return;
    }

    /*
     * Quitamos el parámetro antes de iniciar para que un re-render
     * nunca pueda crear una segunda prueba accidentalmente.
     */
    params.delete("testAgent");

    const query = params.toString();
    const cleanUrl =
      window.location.pathname +
      (query ? `?${query}` : "") +
      window.location.hash;

    window.history.replaceState(null, "", cleanUrl);

    void startInternalTest();
  }, [canTestAgent]);

  useEffect(() => {
    let alive = true;

    async function loadConnectedChannels() {
      try {
        const response = await fetch("/api/inbox/channels", {
          cache: "no-store",
        });

        const data =
          (await readJson(response)) as ConnectedChannelsResponse;

        if (
          !alive ||
          !response.ok ||
          !data.ok ||
          !Array.isArray(data.channels)
        ) {
          return;
        }

        setConnectedChannels(data.channels);

        if (data.channels.length) {
          setChannelFilter((current) =>
            current === "all" || data.channels!.some(
              (item) => item.channel === current,
            )
              ? current
              : data.channels![0].channel,
          );
        }
      } catch {
        /*
         * Si el endpoint técnico falla, la Bandeja sigue funcionando
         * y más abajo usamos los canales detectados en las conversaciones.
         */
      }
    }

    void loadConnectedChannels();

    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = selected?.session.id ?? "";
  }, [selected?.session.id]);

  useEffect(() => {
    setMobileActionsOpen(false);
  }, [selected?.session.id]);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<number | null>(null);

  async function loadIdentityAndPresence() {
    try {
      const meResponse = await fetch("/api/auth/session", {
        cache: "no-store",
      });
      const me = (await readJson(meResponse)) as {
        ok?: boolean;
        error?: string;
        session?: CurrentUser;
      };
      if (!meResponse.ok || !me.ok || !me.session?.userId)
        throw new Error(me.error || "No se pudo identificar al usuario.");
      setCurrentUser(me.session);
      const presenceResponse = await fetch("/api/advisor-presence", {
        cache: "no-store",
      });
      const data = (await readJson(
        presenceResponse,
      )) as AdvisorPresenceResponse;
      if (!presenceResponse.ok || !data.ok || !data.advisor)
        throw new Error(data.error || "No se pudo cargar la disponibilidad.");
      setPresence(data.advisor);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo cargar tu disponibilidad.",
      );
    }
  }

  async function changePresence(status: AdvisorStatus) {
    setPresenceLoading(true);

    try {
      const response = await fetch("/api/advisor-presence", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await readJson(response)) as AdvisorPresenceResponse;

      if (!response.ok || !data.ok || !data.advisor) {
        throw new Error(data.error || "No se pudo guardar la disponibilidad.");
      }

      setPresence(data.advisor);
      setError("");

      const assignedPendingCount = Math.max(
        0,
        Number(data.assignedPendingCount) || 0,
      );

      if (assignedPendingCount > 0) {
        setActionMessage(
          assignedPendingCount === 1
            ? "Se asignó 1 conversación pendiente."
            : `Se asignaron ${assignedPendingCount} conversaciones pendientes.`,
        );
        await loadList(false);
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo guardar la disponibilidad.",
      );
    } finally {
      setPresenceLoading(false);
    }
  }

  useEffect(() => {
    if (!currentUser?.userId || presence?.status !== "available") {
      return;
    }

    let cancelled = false;

    const heartbeat = async () => {
      if (cancelled || document.visibilityState !== "visible") {
        return;
      }

      try {
        const response = await fetch("/api/advisor-presence", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "available" }),
          cache: "no-store",
        });
        const data = (await readJson(response)) as AdvisorPresenceResponse;

        if (cancelled || !response.ok || !data.ok || !data.advisor) {
          return;
        }

        setPresence(data.advisor);

        const assignedPendingCount = Math.max(
          0,
          Number(data.assignedPendingCount) || 0,
        );

        if (assignedPendingCount > 0) {
          setActionMessage(
            assignedPendingCount === 1
              ? "Se asignó 1 conversación pendiente."
              : `Se asignaron ${assignedPendingCount} conversaciones pendientes.`,
          );
          await loadList(false);
        }
      } catch {
        // La bandeja sigue operando; el próximo heartbeat reintentará.
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void heartbeat();
      }
    };

    void heartbeat();
    const interval = window.setInterval(() => void heartbeat(), 60_000);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [currentUser?.userId, presence?.status]);

  async function readJson(response: Response) {
    const contentType = response.headers.get("content-type") ?? "";

    if (!contentType.includes("application/json")) {
      const text = await response.text();
      throw new Error(text || "La respuesta de Chat Pro no fue válida.");
    }

    return response.json();
  }

  async function loadAdvisorFilters() {
    try {
      const response = await fetch(
        "/api/inbox?mode=transfer-targets",
        { cache: "no-store" },
      );

      const data =
        (await readJson(response)) as TransferTargetsResponse;

      if (!response.ok || !data.ok) {
        throw new Error(
          data.error || "No se pudieron cargar los asesores.",
        );
      }

      const options = new Map<string, AdvisorFilterOption>();

      if (currentUser?.userId) {
        options.set(currentUser.userId, {
          userId: currentUser.userId,
          fullName: currentUser.fullName,
        });
      }

      for (const target of data.targets ?? []) {
        options.set(target.userId, {
          userId: target.userId,
          fullName: target.fullName,
        });
      }

      setAdvisorFilters(
        Array.from(options.values()).sort((left, right) =>
          left.fullName.localeCompare(right.fullName, "es-CO"),
        ),
      );
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudieron cargar los asesores.",
      );
    }
  }

  async function loadList(
    showSpinner = true,
    options: {
      append?: boolean;
      reset?: boolean;
      lightRefresh?: boolean;
    } = {},
  ) {
    const append = options.append === true;
    const reset = options.reset === true;
    // The waiting queue must reconcile removals on every refresh, including
    // assignments made by other advisors. Only "all" keeps cached older rows.
    const lightRefresh = options.lightRefresh === true && filter === "all";

    const listRequestId = append ? listRequestRef.current : ++listRequestRef.current;
    const listController = append ? null : new AbortController();

    if (!append && listController) {
      listAbortRef.current?.abort();
      listAbortRef.current = listController;
    }

    if (append) {
      setLoadingMoreSessions(true);
    } else if (showSpinner) {
      setLoadingList(true);
    }

    try {
      const loadedOffset = nextSessionsOffsetRef.current;
      const requestedOffset = append ? loadedOffset : 0;
      const requestedLimit = append
        ? 20
        : reset || lightRefresh
          ? 20
          : Math.max(loadedOffset, 20);

      const params = new URLSearchParams({
        status: filter,
        order: allOrder,
        limit: String(requestedLimit),
        offset: String(requestedOffset),
      });
      // Five-second refreshes reuse the already loaded read-only automation
      // threads; full refresh still reloads them once a minute.
      if (lightRefresh) {
        params.set("includeAutomations", "false");
      }

      if (debouncedSearch.trim()) {
        params.set("search", debouncedSearch.trim());
      }

      if (filter === "human" && advisorFilter) {
        params.set("advisor", advisorFilter);
      }

      const response = await fetch(`/api/inbox?${params.toString()}`, {
        cache: "no-store",
        signal: listController?.signal,
      });
      const data = (await readJson(response)) as ApiList;

      if (listRequestId !== listRequestRef.current) {
        return;
      }

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "No se pudo cargar la bandeja.");
      }

      if(data.viewScope) setViewScope(data.viewScope);
      if(data.workload){workloadRef.current=data.workload;setWorkload(data.workload);}
      if(data.personalReplies){
        const own=data.personalReplies;
        const active=activeSessionIdRef.current;
        for(const r of own) if(r.id===active) openedReplies.current.set(r.id,Date.parse(r.at));
        setReplies(own.filter(r=>r.id!==active&&Date.parse(r.at)>(openedReplies.current.get(r.id)??replyFloor.current)).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)));
      }
      if(data.queueSettings) setQueueSettings({...defaultQueueSettings,...data.queueSettings});
      setCanTakeNext(data.canTakeNext===true);
      const incoming = (data.sessions ?? []).filter((session) =>
        matchesInboxFilter(session, filter, advisorFilter),
      );

      if (append) {
        setSessions((current) => {
          const merged = new Map(
            current.map((session) => [session.id, session]),
          );

          for (const session of incoming) {
            merged.set(session.id, session);
          }

          return Array.from(merged.values()).sort(
            (a, b) =>
              new Date(b.lastMessageAt).getTime() -
              new Date(a.lastMessageAt).getTime(),
          );
        });
      } else if (lightRefresh) {
        setSessions((current) => {
          const incomingIds = new Set(
            incoming.map((session) => session.id),
          );

          const merged = new Map(
            current
              .filter(
                (session) =>
                  session.pendingCount <= 0 ||
                  incomingIds.has(session.id),
              )
              .map((session) => [session.id, session]),
          );

          for (const session of incoming) {
            merged.set(session.id, session);
          }

          return Array.from(merged.values()).sort(
            (a, b) =>
              new Date(b.lastMessageAt).getTime() -
              new Date(a.lastMessageAt).getTime(),
          );
        });
      } else {
        setSessions(incoming);
      }

      pendingSessionsTotalRef.current = Math.max(
        0,
        Number(data.pendingTotal) || 0,
      );

      if (!lightRefresh) {
        setHasMoreSessions(data.hasMore === true);

        const resolvedNextOffset = Math.max(
          0,
          Number(data.nextOffset) || 0,
        );

        nextSessionsOffsetRef.current = resolvedNextOffset;
        setNextSessionsOffset(resolvedNextOffset);
      }

      setError("");
    } catch (caught) {
      if (caught instanceof Error && caught.name === "AbortError") {
        return;
      }

      if (listRequestId !== listRequestRef.current) {
        return;
      }

      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo cargar la bandeja.",
      );
    } finally {
      if (append) {
        setLoadingMoreSessions(false);
      } else if (showSpinner) {
        setLoadingList(false);
      }
    }
  }

  function blankTemplateVariables(
    template: WhatsappTemplate,
  ): Record<string, string> {
    return Object.fromEntries(
      whatsappTemplateVariableKeys(template).map((key) => [key, ""]),
    );
  }

  function selectWhatsappTemplate(templateId: string) {
    setSelectedTemplateId(templateId);
    setTemplateError("");

    const template =
      whatsappTemplates.find((item) => item.id === templateId) ?? null;

    setTemplateVariables(template ? blankTemplateVariables(template) : {});
  }

  async function openWhatsappTemplateDialog() {
    if (
      !canSendTemplates ||
      !selected ||
      selected.historyRestricted
    ) return;

    setTemplateOpen(true);
    setTemplateLoading(true);
    setTemplateError("");

    try {
      const response = await fetch("/api/whatsapp-templates", {
        cache: "no-store",
      });
      const data = (await readJson(response)) as WhatsappTemplatesResponse;

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "No se pudieron cargar las plantillas.");
      }

      const approved = (data.templates ?? []).filter(
        (template) => template.status.trim().toUpperCase() === "APPROVED",
      );
      const bindings = data.bindings ?? [];
      const events = data.eventDefinitions ?? [];

      setWhatsappTemplates(approved);
      setWhatsappTemplateBindings(bindings);
      setWhatsappTemplateEvents(events);

      const existing =
        preparedTemplate?.sessionId === selected.session.id
          ? (approved.find(
              (template) => template.id === preparedTemplate.templateId,
            ) ?? null)
          : null;
      const initial = existing ?? approved[0] ?? null;

      setSelectedTemplateId(initial?.id ?? "");
      setTemplateVariables(
        existing && preparedTemplate
          ? preparedTemplate.variables
          : initial
            ? blankTemplateVariables(initial)
            : {},
      );
    } catch (caught) {
      setWhatsappTemplates([]);
      setWhatsappTemplateBindings([]);
      setWhatsappTemplateEvents([]);
      setSelectedTemplateId("");
      setTemplateVariables({});
      setTemplateError(
        caught instanceof Error
          ? caught.message
          : "No se pudieron cargar las plantillas.",
      );
    } finally {
      setTemplateLoading(false);
    }
  }

  function prepareWhatsappTemplate() {
    if (!selected) return;

    const template =
      whatsappTemplates.find((item) => item.id === selectedTemplateId) ?? null;

    if (!template) {
      setTemplateError("Selecciona una plantilla aprobada.");
      return;
    }

    const variableKeys = whatsappTemplateVariableKeys(template);
    const missing = variableKeys.filter(
      (key) => !templateVariables[key]?.trim(),
    );

    if (missing.length) {
      setTemplateError(
        `Completa ${
          missing.length === 1
            ? `la variable ${missing[0]}`
            : `las variables ${missing.join(", ")}`
        }.`,
      );
      return;
    }

    const usageLabels = whatsappTemplateUsageLabels(
      template.id,
      whatsappTemplateBindings,
      whatsappTemplateEvents,
    );

    setPreparedTemplate({
      sessionId: selected.session.id,
      templateId: template.id,
      name: template.name,
      language: template.language,
      variables: { ...templateVariables },
      preview: renderWhatsappTemplatePreview(template, templateVariables),
      usageLabels,
    });
    setTemplateOpen(false);
    setTemplateError("");
    setActionMessage(
      `Plantilla ${template.name} preparada. Todavía no se ha enviado.`,
    );
  }

  function editPreparedWhatsappTemplate() {
    if (!preparedTemplate) return;

    setSelectedTemplateId(preparedTemplate.templateId);
    setTemplateVariables({ ...preparedTemplate.variables });
    setTemplateError("");
    setTemplateOpen(true);
  }

  async function sendPreparedWhatsappTemplate() {
    if (!selected || !preparedTemplate || templateSending) return;

    if (preparedTemplate.sessionId !== selected.session.id) {
      setError("La plantilla preparada no corresponde a esta conversación.");
      return;
    }

    setTemplateSending(true);
    setActionMessage("");
    setError("");

    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: selected.session.id,
          action: "template",
          templateId: preparedTemplate.templateId,
          variables: preparedTemplate.variables,
        }),
      });
      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        warning?: string | null;
      };

      if (!response.ok || !data.ok) {
        throw new Error(data.error || "No se pudo enviar la plantilla.");
      }

      const sessionId = selected.session.id;
      if(activeSessionIdRef.current===sessionId)attentionVisitRef.current={sessionId,engaged:true};

      setPreparedTemplate(null);
      setTemplateOpen(false);
      setSelectedTemplateId("");
      setTemplateVariables({});
      await loadList(false);
      await openConversation(sessionId, true);
      setActionMessage(
        data.warning?.trim() ||
          "Plantilla enviada por WhatsApp. La conversación quedó abierta para continuar como asesor.",
      );
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo enviar la plantilla.",
      );
    } finally {
      setTemplateSending(false);
    }
  }

  async function loadQuickReplies() {
    try {
      const response = await fetch("/api/quick-replies", { cache: "no-store" });
      const data = (await readJson(response)) as {
        ok?: boolean;
        quickReplies?: QuickReply[];
      };

      if (response.ok && data.ok) {
        setQuickReplies(
          (data.quickReplies ?? []).filter((reply) => reply.isActive),
        );
      }
    } catch {
      // La bandeja sigue funcionando si las respuestas rápidas no cargan.
    }
  }

  const HISTORY_PAGE_SIZE = 120;

  function removeClosedConversation(sessionId: string,keepChat=false) {
    // A successful close is definitive; never re-open that chat just to refresh it.
    setSessions((current) => current.filter((item) => item.id !== sessionId));
    if(attentionVisitRef.current?.sessionId===sessionId)attentionVisitRef.current=null;
    if (!keepChat && activeSessionIdRef.current === sessionId) {
      activeSessionIdRef.current = "";
      setSelected((current) =>
        current?.session.id === sessionId ? null : current,
      );
      setMobileActionsOpen(false);
    }

    // Notifications and customer links can navigate with ?session=<id>.
    // Remove only the closed target so reloading the page won't open it again.
    const url = new URL(window.location.href);
    if (url.searchParams.get("session") === sessionId) {
      url.searchParams.delete("session");
      window.history.replaceState(window.history.state, "", url);
    }
  }

  async function openConversation(
    sessionId: string,
    silent = false,
    afterCreatedAt = "",
    automatic = false,
  ) {
    /*
     * El polling automático y la navegación manual usan solicitudes
     * independientes. Así una actualización silenciosa nunca invalida
     * el clic del usuario.
     */
    // Opening and background refreshes never request an attention tag.
    // Only explicit exit handlers below may do so.
    if (silent) {
      if (takingNextRef.current || activeSessionIdRef.current !== sessionId) return;
      if (silentConversationBusyRef.current) {
        return;
      }

      if (
        openingSessionIdRef.current &&
        openingSessionIdRef.current !== sessionId
      ) {
        return;
      }

      silentConversationBusyRef.current = true;
    } else {
      /*
       * Segundo clic sobre el mismo chat mientras ya está abriendo:
       * no genera otra solicitud.
       */
      if (openingSessionIdRef.current === sessionId) {
        return;
      }

      openingSessionIdRef.current = sessionId;
      setOpeningSessionId(sessionId);

      /*
       * Si el usuario pulsa otro chat antes de terminar el anterior,
       * cancelamos físicamente la solicitud vieja.
       */
      manualConversationAbortRef.current?.abort();
      manualConversationAbortRef.current = new AbortController();

      setLoadingChat(true);
      setActionMessage("");
      setError("");
    }

    const requestRef = silent
      ? silentConversationRequestRef
      : conversationRequestRef;

    const requestId = ++requestRef.current;

    try {
      const params = new URLSearchParams({ sessionId });

      if (silent && afterCreatedAt) {
        params.set("after", afterCreatedAt);
      } else {
        // Initial load needs history; repeated delivery-status checks need
        // only the latest page. Merge keeps older messages on screen.
        params.set(
          "messageLimit",
          String(silent ? 35 : HISTORY_PAGE_SIZE),
        );
      }

      const response = await fetch(`/api/inbox?${params.toString()}`, {
        cache: "no-store",
        signal: silent
          ? undefined
          : manualConversationAbortRef.current?.signal,
      });
      const data = (await readJson(response)) as ApiConversation;

      if (requestId !== requestRef.current) {
        return;
      }

      if (
        response.status === 400 &&
        typeof data.message === "string" &&
        data.message.startsWith("La conversación está finalizada.")
      ) {
        // Also reconcile close actions performed by another advisor or tab.
        removeClosedConversation(sessionId);
        if (!silent) {
          setError("");
          setActionMessage("Conversación finalizada.");
        }
        return;
      }

      if (!response.ok || !data.ok || !data.session || !data.company) {
        throw new Error(data.message || data.error || "No se pudo abrir la conversación.");
      }

      const company = data.company;
      const session = data.session;

      if (silent) {
        setSelected((current) => {
          if (!current || current.session.id !== sessionId) {
            return current;
          }

          const incoming = data.messages ?? [];
          // Keep optimistic replies visible until an actual server message
          // replaces them. Previously every 4-second poll erased outgoing
          // bubbles before the Meta send had finished.
          const confirmedCurrentMessages = current.messages.filter(
            (item) =>
              !(typeof item.id === "string" &&
                item.id.startsWith("optimistic-")),
          );
          const unresolvedOptimistic = current.messages.filter(
            (item) => {
              if (!(typeof item.id === "string" &&
                  item.id.startsWith("optimistic-"))) return false;
              return !incoming.some((confirmed) =>
                confirmed.authorType === "advisor" &&
                confirmed.message === item.message &&
                confirmed.createdAt &&
                item.createdAt &&
                Math.abs(
                  new Date(confirmed.createdAt).getTime() -
                  new Date(item.createdAt).getTime(),
                ) < 120000,
              );
            },
          );

          // Updated Meta delivery status from the server wins, while an
          // unconfirmed send stays rendered until acknowledged or failed.
          const combined = [
            ...incoming,
            ...confirmedCurrentMessages,
            ...unresolvedOptimistic,
          ];

          const uniqueMessages: InboxMessage[] = [];
          const seen = new Set<string>();

          for (const item of combined) {
            const key =
              item.id ??
              `${item.sessionId}-${item.createdAt ?? ""}-${item.authorType}-${item.message}`;

            if (seen.has(key)) {
              continue;
            }

            seen.add(key);
            uniqueMessages.push(item);
          }

          uniqueMessages.sort((first, second) => {
            const firstTime = first.createdAt
              ? new Date(first.createdAt).getTime()
              : 0;
            const secondTime = second.createdAt
              ? new Date(second.createdAt).getTime()
              : 0;

            return firstTime - secondTime;
          });

          return {
            ...current,
            company,
            session,
            contact: data.contact ?? current.contact,
            messages: uniqueMessages,
            historyRestricted: data.historyRestricted === true,
          };
        });
      } else {
        const initialMessages = data.messages ?? [];
        if (attentionVisitRef.current?.sessionId !== sessionId) {
          attentionVisitRef.current = { sessionId, engaged: !automatic };
        }
        activeSessionIdRef.current = sessionId;

        setSelected({
          company,
          session,
          contact: data.contact ?? null,
          messages: initialMessages,
          historyRestricted: data.historyRestricted === true,
        });

        setHasOlderMessages(
          data.historyRestricted !== true &&
          initialMessages.length >= HISTORY_PAGE_SIZE,
        );

        loadingOlderMessagesRef.current = false;
        preserveScrollOnPrependRef.current = false;
        stickToBottomRef.current = true;
        autoScrollSessionRef.current = "";

        setReplies(list=>list.filter(r=>r.id!==sessionId));
        openedReplies.current.set(sessionId,Date.parse(session.lastCustomerMessageAt||'')||Date.now());
        setMessage(conversationDraftsRef.current[sessionId] ?? "");
        setQuickReplyOpen(false);
        setActionMessage("");
        setPreparedTemplate(null);
        setTemplateOpen(false);
        setSelectedTemplateId("");
        setTemplateVariables({});
        setTemplateError("");
      }

      setError("");
      return true;
    } catch (caught) {
      if (caught instanceof Error && caught.name === "AbortError") {
        return;
      }

      if (requestId !== requestRef.current) {
        return;
      }

      if (!silent) {
        setError(
          caught instanceof Error
            ? caught.message
            : "No se pudo abrir la conversación.",
        );
      }
    } finally {
      if (silent) {
        if (requestId === silentConversationRequestRef.current) {
          silentConversationBusyRef.current = false;
        }
      } else if (requestId === conversationRequestRef.current) {
        setLoadingChat(false);

        if (openingSessionIdRef.current === sessionId) {
          openingSessionIdRef.current = "";
          setOpeningSessionId("");
        }
      }
    }
  }

  async function loadOlderMessages() {
    if (
      !selected ||
      loadingChat ||
      loadingOlderMessagesRef.current ||
      !hasOlderMessages ||
      selected.historyRestricted === true
    ) {
      return;
    }

    const sessionId = selected.session.id;

    const earliestMessage = selected.messages.find(
      (item) =>
        typeof item.createdAt === "string" &&
        item.createdAt.trim(),
    );

    const before = earliestMessage?.createdAt?.trim() ?? "";

    if (!before) {
      setHasOlderMessages(false);
      return;
    }

    const feed = messageFeedRef.current;

    const previousScrollHeight = feed?.scrollHeight ?? 0;
    const previousScrollTop = feed?.scrollTop ?? 0;

    loadingOlderMessagesRef.current = true;
    setLoadingOlderMessages(true);

    try {
      const params = new URLSearchParams({
        sessionId,
        before,
        messageLimit: String(HISTORY_PAGE_SIZE),
      });

      const response = await fetch(
        `/api/inbox?${params.toString()}`,
        { cache: "no-store" },
      );

      const data = (await readJson(response)) as ApiConversation;

      if (
        !response.ok ||
        !data.ok ||
        !data.session ||
        !data.company
      ) {
        throw new Error(
          data.error ||
          "No se pudo cargar el historial anterior.",
        );
      }

      if (activeSessionIdRef.current !== sessionId) {
        return;
      }

      const olderMessages = data.messages ?? [];

      setHasOlderMessages(
        olderMessages.length >= HISTORY_PAGE_SIZE,
      );

      if (!olderMessages.length) {
        return;
      }

      preserveScrollOnPrependRef.current = true;

      setSelected((current) => {
        if (
          !current ||
          current.session.id !== sessionId
        ) {
          return current;
        }

        const combined = [
          ...olderMessages,
          ...current.messages,
        ];

        const uniqueMessages: InboxMessage[] = [];
        const seen = new Set<string>();

        for (const item of combined) {
          const key =
            item.id ??
            `${item.sessionId}-${item.createdAt ?? ""}-${item.authorType}-${item.message}`;

          if (seen.has(key)) {
            continue;
          }

          seen.add(key);
          uniqueMessages.push(item);
        }

        uniqueMessages.sort((first, second) => {
          const firstTime = first.createdAt
            ? new Date(first.createdAt).getTime()
            : 0;

          const secondTime = second.createdAt
            ? new Date(second.createdAt).getTime()
            : 0;

          return firstTime - secondTime;
        });

        return {
          ...current,
          company: data.company!,
          session: data.session!,
          contact: data.contact ?? current.contact,
          messages: uniqueMessages,
          historyRestricted:
            data.historyRestricted === true,
        };
      });

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const currentFeed = messageFeedRef.current;

          if (
            currentFeed &&
            activeSessionIdRef.current === sessionId
          ) {
            const addedHeight =
              currentFeed.scrollHeight -
              previousScrollHeight;

            currentFeed.scrollTop =
              previousScrollTop + addedHeight;
          }

          preserveScrollOnPrependRef.current = false;
        });
      });
    } catch (caught) {
      preserveScrollOnPrependRef.current = false;

      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo cargar el historial anterior.",
      );
    } finally {
      loadingOlderMessagesRef.current = false;

      if (activeSessionIdRef.current === sessionId) {
        setLoadingOlderMessages(false);
      }
    }
  }

  function getAttentionTag(session:ConversationSession){
    return savedTags.current[session.id]||String(session.context?.mw1_attention_tag||'')||workloadRef.current.find(r=>r.session_id===session.id)?.attention_tag||'';
  }
  function showTagDialog():Promise<boolean>{
    if(!selected||selected.session.attentionStatus!=='human'||selected.historyRestricted)return Promise.resolve(true);
    if(tagResolver.current)return Promise.resolve(false);
    const existing=getAttentionTag(selected.session);
    setTagChoice('');setTagCatalogReady(false);
    setTagError('');setTagDialog({sessionId:selected.session.id,name:customerLabel(selected.session.customerPhone,selected.contact)});
    const result=new Promise<boolean>(resolve=>{tagResolver.current=resolve});
    void refreshAttentionCatalog(existing);
    return result;
  }
  async function refreshAttentionCatalog(existing=''){
    const resolver=tagResolver.current;
    if(!resolver)return;
    setTagCatalogLoading(true);setTagCatalogReady(false);setTagError('');
    const definitions=await loadContactTags();
    if(tagResolver.current!==resolver)return;
    setTagCatalogLoading(false);
    if(definitions===null){setTagError('No se pudieron consultar las etiquetas de tu empresa. Intenta nuevamente.');return;}
    const active=definitions.filter(t=>t.isActive);
    setTagChoice(current=>active.some(t=>t.name===current)?current:active.some(t=>t.name===existing)?existing:'');
    setTagCatalogReady(true);
  }
  async function ensureAttentionTag(){
    if(!selected)return true;
    const session=selected.session;
    if(!requiresAttentionTagOnExit({
      sessionId:session.id,visit:attentionVisitRef.current,required:queueSettings.requireAttentionTag,
      ownHumanChat:session.attentionStatus==='human'&&Boolean(currentUser?.userId)&&session.assignedToUserId===currentUser?.userId,
      restricted:Boolean(selected.historyRestricted),exempt:Boolean(session.context?.internal_test||session.context?.read_only_automation),
      attentionTag:getAttentionTag(session),contactTags:selected.contact?.tags??[],
    }))return true;
    return showTagDialog();
  }
  function dismissTag(accepted:boolean){
    const resolve=tagResolver.current;tagResolver.current=null;setTagDialog(null);setTagError('');resolve?.(accepted);
  }
  async function saveAttentionTag(){
    if(!tagDialog||!tagChoice||tagBusy||!tagCatalogReady||!tagDefinitions.some(t=>t.isActive&&t.name===tagChoice))return;
    setTagBusy(true);setTagError('');
    try{
      const response=await fetch('/api/inbox',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'attention_tag',sessionId:tagDialog.sessionId,message:tagChoice})});
      const data=await readJson(response) as {ok?:boolean;error?:string;message?:string;tag?:string};
      if(!response.ok||!data.ok)throw new Error(data.message||data.error||'No se pudo guardar la etiqueta.');
      const id=tagDialog.sessionId,label=data.tag||tagChoice;
      savedTags.current[id]=label;
      setSelected(c=>c?.session.id===id?{...c,session:{...c.session,context:{...c.session.context,mw1_attention_tag:label}}}:c);
      setSessions(list=>list.map(c=>c.id===id?{...c,context:{...c.context,mw1_attention_tag:label}}:c));
      setWorkload(list=>list.map(r=>r.session_id===id?{...r,attention_tag:label}:r));
      dismissTag(true);
    }catch(e){setTagError(e instanceof Error?e.message:'No se pudo guardar.');}
    finally{setTagBusy(false);}
  }
  function engageAttentionVisit(){
    if(selected&&!loadingChat&&activeSessionIdRef.current===selected.session.id)
      attentionVisitRef.current={sessionId:selected.session.id,engaged:true};
  }
  async function navigateToConversation(sessionId:string){
    if(selected?.session.id===sessionId)return;
    if(!canNavigate()||!await ensureAttentionTag())return;
    await openConversation(sessionId);
  }
  async function leaveChat(){
    if(!canNavigate()||!await ensureAttentionTag())return false;
    attentionVisitRef.current=null;
    activeSessionIdRef.current='';
    setSelected(null);
    const url=new URL(window.location.href);
    if(url.searchParams.has('session')){
      url.searchParams.delete('session');
      window.history.replaceState(window.history.state,'',url);
    }
    return true;
  }
  async function beforeSidebarNavigate(href:string){
    if(href==='/'){
      await leaveChat();
      return false;
    }
    return canNavigate()&&await ensureAttentionTag();
  }
  function canNavigate(ignoreClaim=false){
    if(!ignoreClaim&&takingNextRef.current||actionLoading||loadingChat||imageSending||attachmentSending||audioSending||recording||audioBlob||imageFiles.length||attachmentFile){
      setQueueNote('Termina el envío, la grabación o el adjunto antes de cambiar.');return false;
    }
    if(!ignoreClaim&&message.trim()&&selected){
      if(!window.confirm('Tienes un borrador. ¿Guardarlo en este chat y continuar?'))return false;
      conversationDraftsRef.current[selected.session.id]=message;
    }
    return true;
  }
  async function goNext(){
    if(!canNavigate())return;
    const active=workloadRef.current.filter(r=>r.work_state==='active'&&r.session_id!==selected?.session.id);
    const reply=replies.find(r=>active.some(x=>x.session_id===r.id));
    const unseen=active.find(r=>r.reply_at&&Date.parse(r.reply_at)>(openedReplies.current.get(r.session_id)??0));
    const fallback=active.find(r=>!openedReplies.current.has(r.session_id));
    const next=reply||(unseen?{id:unseen.session_id,at:unseen.reply_at!}:fallback?{id:fallback.session_id,at:fallback.last_customer_at||new Date().toISOString()}:undefined);
    if(!next&&workloadRef.current.filter(r=>r.work_state==='active').length>=queueSettings.activeLimit){
      const target=active[0];if(target){if(await ensureAttentionTag())await openConversation(target.session_id);return;}
      setQueueNote('Capacidad completa. Continúa con tus conversaciones activas.');return;
    }
    if(!next){if(canTakeNext&&queueSettings.takeNextEnabled&&await ensureAttentionTag())await takeNextConversation();return;}
    if(!await ensureAttentionTag())return;
    takingNextRef.current=true;setTakingNext(true);
    try{
      await openConversation(next.id);
      if(activeSessionIdRef.current===next.id){
        openedReplies.current.set(next.id,Date.parse(next.at));
        setReplies(list=>list.filter(r=>r.id!==next.id||r.at!==next.at));
      }
    }finally{takingNextRef.current=false;setTakingNext(false)}
  }
  async function takeNextConversation(){
    if(takingNextRef.current) return;
    takingNextRef.current=true;setTakingNext(true);setActionMessage('');
    try{
      const response=await fetch('/api/inbox',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'take_next'})});
      const data=await readJson(response) as {ok?:boolean;error?:string;sessionId?:string|null;channel?:ConversationChannel};
      if(!response.ok||!data.ok) throw new Error(data.error||'No se pudo tomar la siguiente conversación.');
      if(!data.sessionId){setQueueNote('No hay cupos o conversaciones disponibles. Revisa tus chats activos.');return;}
      setChannelFilter('all');
      setWorkTab('all');setAttentionFilter('');setMobileSearch('');setUnreadOnly(false);setAdvisorFilter('');setFilter('all');setCategoryFilter('all');
      await openConversation(data.sessionId);
      await loadList(false,{reset:true});
    }catch(caught){setQueueNote(caught instanceof Error?caught.message:'No se pudo tomar la conversación.');}
    finally{takingNextRef.current=false;setTakingNext(false);}
  }

  async function refreshClosureCatalog(){
    setCloseCatalog(null);setCloseCatalogError(false);
    const catalog=await loadContactTags();
    if(!closeResolver.current)return;
    if(catalog===null){setCloseCatalogError(true);return;}
    setCloseCatalog(catalog.filter(t=>t.isActive));
  }
  function requestClosure():Promise<{result:string;tag:string;lastMessageAt:string}|null>{
    if(!selected||closeResolver.current)return Promise.resolve(null);
    setCloseOutcome('');setCloseTag('');setCloseCatalog(null);setCloseCatalogError(false);
    setCloseDialog({sessionId:selected.session.id,name:customerLabel(selected.session.customerPhone,selected.contact),lastMessageAt:selected.session.lastMessageAt});
    const p=new Promise<{result:string;tag:string;lastMessageAt:string}|null>(resolve=>{closeResolver.current=resolve;});
    void refreshClosureCatalog();
    return p;
  }
  function finishClosureDialog(confirmed:boolean){
    if(confirmed&&(!closeDialog||!closeOutcome||!closeCatalog||closeCatalog.length&&!closeCatalog.some(t=>t.name===closeTag)))return;
    const resolve=closeResolver.current;closeResolver.current=null;setCloseDialog(null);
    resolve?.(confirmed&&closeDialog?{result:closeOutcome,tag:closeTag,lastMessageAt:closeDialog.lastMessageAt}:null);
  }
  async function runAction(action: "take" | "close" | "resume_ai" | "message") {
    if (!selected || actionLoading || advancingAfterClose) return;
    if(action==='resume_ai'&&!await ensureAttentionTag())return;
    const sessionId = selected.session.id;
    let disposition:{result:string;tag:string;lastMessageAt:string}|null=null;
    if(action==='close'){
      if(loadingChat||imageSending||attachmentSending||audioSending||recording||audioBlob||imageFiles.length||attachmentFile||message.trim()){
        setQueueNote('Envía o limpia el borrador y termina los adjuntos antes de finalizar.');return;
      }
      disposition=await requestClosure();
      if(!disposition||activeSessionIdRef.current!==sessionId)return;
    }

    const cleanMessage = message.trim();

    if (action === "message" && !cleanMessage) return;

    if (action === "message") {
      stickToBottomRef.current = true;
    }

    const optimisticId = `optimistic-${Date.now()}`;
    const optimisticCreatedAt = new Date().toISOString();

    if (action === "message") {
      const optimisticMessage: InboxMessage = {
        id: optimisticId,
        sessionId,
        message: cleanMessage,
        sender: "assistant",
        authorType: "advisor",
        messageType: "text",
        mediaMimeType: null,
        mediaStoragePath: null,
        mediaVoice: false,
        createdAt: optimisticCreatedAt,
      };

      setSelected((current) => {
        if (!current || current.session.id !== sessionId) {
          return current;
        }

        return {
          ...current,
          session: {
            ...current.session,
            lastMessageAt: optimisticCreatedAt,
            pendingCount: 0,
            pendingSince: null,
          },
          messages: [...current.messages, optimisticMessage],
        };
      });

      /*
       * La lista lateral también cambia inmediatamente.
       * No esperamos otra consulta al servidor para mostrar el mensaje.
       */
      setSessions((current) =>
        current.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                lastMessageAt: optimisticCreatedAt,
                pendingCount: 0,
                pendingSince: null,
                lastMessage: optimisticMessage,
              }
            : session,
        ),
      );

      conversationDraftsRef.current[sessionId] = "";
      setMessage("");
      setQuickReplyOpen(false);
    }

    setActionLoading(true);
    setActionMessage("");
    setError("");

    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          action,
          message: action === "message" ? cleanMessage : undefined,
          ...(disposition?{closeResult:disposition.result,closeTag:disposition.tag,closeLastMessageAt:disposition.lastMessageAt}:{}),
        }),
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        message?: string;
        session?: ConversationSession;
        nextSessionId?:string|null;
        disposition?:string;
      };

      if (!response.ok || !data.ok) {
        throw new Error(
          data.message || data.error || "No se pudo completar la acción.",
        );
      }

      if (action === "message") {
        /*
         * El mensaje y la lista ya fueron actualizados localmente.
         * No bloqueamos la interfaz haciendo dos consultas adicionales.
         * La actualización normal de la bandeja reconciliará después
         * el estado confirmado del servidor.
         */
      } else if (action === "close") {
        const next=data.nextSessionId;
        removeClosedConversation(sessionId,Boolean(next));
        workloadRef.current=workloadRef.current.filter(r=>r.session_id!==sessionId);
        setWorkload(current=>current.filter(r=>r.session_id!==sessionId));
        if(next){
          takingNextRef.current=true;setTakingNext(true);setAdvancingAfterClose(true);
          try{
            const opened=await openConversation(next,false,'',true);
            if(!opened)removeClosedConversation(sessionId);
          }finally{takingNextRef.current=false;setTakingNext(false);setAdvancingAfterClose(false);}
        }else setWaitingForNext(true);
        void loadList(false);
      } else if (action === "take" && data.session) {
        // The backend already returned the real updated assignment. Show it
        // immediately instead of waiting for a full list AND chat reload.
        // Background polling continues to reconcile concurrent events.
        const confirmed = data.session;
        if(activeSessionIdRef.current===sessionId)attentionVisitRef.current={sessionId,engaged:true};
        setSelected((current) =>
          current?.session.id === sessionId
            ? { ...current, session: { ...current.session, ...confirmed } }
            : current,
        );
        setSessions((current) =>
          current.map((item) =>
            item.id === sessionId ? { ...item, ...confirmed } : item,
          ).filter((item) => matchesInboxFilter(item, filter, advisorFilter)),
        );
        void loadList(false);
      } else {
        // Both refreshes are independent; do not serialize them.
        await Promise.all([
          loadList(false),
          openConversation(sessionId),
        ]);
      }

      const actionLabels: Record<
        "take" | "close" | "resume_ai" | "message",
        string
      > = {
        take: "Conversación tomada. La IA queda pausada mientras respondes.",
        message: "Mensaje enviado por WhatsApp.",
        resume_ai: "Conversación devuelta a la IA.",
        close: data.disposition==='not_resolved'?"Caso guardado y devuelto a pendientes.":"Conversación finalizada.",
      };

      setActionMessage(actionLabels[action]);
    } catch (caught) {
      if (action === "message") {
        setSelected((current) => {
          if (!current || current.session.id !== sessionId) {
            return current;
          }

          return {
            ...current,
            messages: current.messages.filter(
              (item) => item.id !== optimisticId,
            ),
          };
        });

        conversationDraftsRef.current[sessionId] = cleanMessage;
        if (activeSessionIdRef.current === sessionId) {
          setMessage(cleanMessage);
        }
      }

      setActionMessage("");
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo completar la acción.",
      );
    } finally {
      setActionLoading(false);
    }
  }

  async function openTransferDialog() {
    if (!selected) return;

    setTransferLoading(true);
    setTransferOpen(true);
    setTransferTargets([]);
    setTransferTargetUserId("");
    setError("");

    try {
      const response = await fetch("/api/inbox?mode=transfer-targets", {
        cache: "no-store",
      });
      const data = (await readJson(response)) as TransferTargetsResponse;

      if (!response.ok || !data.ok) {
        throw new Error(
          data.error || "No se pudieron cargar los asesores disponibles.",
        );
      }

      const targets = (data.targets ?? []).filter(
        (target) => target.userId !== selected.session.assignedToUserId,
      );

      setTransferTargets(targets);
      setTransferTargetUserId(targets[0]?.userId ?? "");
    } catch (caught) {
      setTransferOpen(false);
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudieron cargar los asesores disponibles.",
      );
    } finally {
      setTransferLoading(false);
    }
  }

  async function confirmTransfer() {
    if(!await ensureAttentionTag())return;
    if (!selected || !transferTargetUserId) return;
    const sessionId = selected.session.id;

    const target = transferTargets.find(
      (item) => item.userId === transferTargetUserId,
    );

    setTransferLoading(true);
    setActionMessage("");
    setError("");

    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          action: "transfer",
          targetUserId: transferTargetUserId,
        }),
      });
      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        message?: string;
        session?: ConversationSession;
      };

      if (!response.ok || !data.ok) {
        throw new Error(
          data.error ||
            data.message ||
            "No se pudo transferir la conversación.",
        );
      }

      setTransferOpen(false);
      setTransferTargets([]);
      setTransferTargetUserId("");
      setSessions((current) => current.map((item) => item.id === sessionId
        ? { ...item, ...data.session, attentionStatus: "human" as const,
            assignedToUserId: data.session?.assignedToUserId ?? transferTargetUserId,
            assignedToName: data.session?.assignedToName ?? target?.fullName ?? item.assignedToName }
        : item).filter((item) => matchesInboxFilter(item, filter, advisorFilter)));
      if (activeSessionIdRef.current === sessionId) {
        activeSessionIdRef.current = "";
        setSelected((current) => current?.session.id === sessionId ? null : current);
      }
      await loadList(false);
      setActionMessage(
        `Conversación transferida a ${target?.fullName ?? "otro asesor"}.`,
      );
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo transferir la conversación.",
      );
    } finally {
      setTransferLoading(false);
    }
  }

  async function startInternalTest() {
    setInternalTestLoading(true);

    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "internal_test_start",
        }),
      });
      const data = (await readJson(response)) as ApiConversation;

      if (!response.ok || !data.ok || !data.conversation) {
        throw new Error(
          data.error || "No se pudo iniciar la prueba del agente.",
        );
      }

      setSelected(data.conversation);
      conversationDraftsRef.current[data.conversation.session.id] = "";
      setMessage("");
      setQuickReplyOpen(false);
      setError("");
      await loadList(false);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo iniciar la prueba del agente.",
      );
    } finally {
      setInternalTestLoading(false);
    }
  }

  async function sendInternalTestMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selected || !message.trim()) return;

    setInternalTestLoading(true);

    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "internal_test_message",
          sessionId: selected.session.id,
          message,
        }),
      });
      const data = (await readJson(response)) as ApiConversation;

      if (!response.ok || !data.ok || !data.conversation) {
        throw new Error(
          data.error || "No se pudo enviar el mensaje de prueba.",
        );
      }

      setSelected(data.conversation);
      conversationDraftsRef.current[data.conversation.session.id] = "";
      setMessage("");
      setQuickReplyOpen(false);
      setError("");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo enviar el mensaje de prueba.",
      );
    } finally {
      setInternalTestLoading(false);
    }
  }

  function stopAudioTracks() {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  }

  function clearRecordingTimer() {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  }

  function clearAudioDraft() {
    if (audioPreviewUrl) {
      URL.revokeObjectURL(audioPreviewUrl);
    }

    setAudioBlob(null);
    setAudioPreviewUrl("");
    setRecordingSeconds(0);
    audioChunksRef.current = [];
  }

  async function startAudioRecording() {
    if (
      typeof MediaRecorder === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setError(
        "Este navegador no permite grabar audio. Usa Chrome, Safari o Edge actualizado.",
      );
      return;
    }

    try {
      clearAudioDraft();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });
      mediaStreamRef.current = stream;

      const candidates = [
        "audio/webm;codecs=opus",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ];
      const mimeType = candidates.find((candidate) =>
        MediaRecorder.isTypeSupported(candidate),
      );
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      setRecordingSeconds(0);
      setError("");

      recorder.ondataavailable = (event) => {
        if (event.data.size) {
          audioChunksRef.current.push(event.data);
        }
      };
      recorder.onstop = () => {
        clearRecordingTimer();
        stopAudioTracks();
        setRecording(false);

        const blob = new Blob(audioChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });

        if (!blob.size) {
          setError("No se pudo guardar la grabación.");
          return;
        }

        const preview = URL.createObjectURL(blob);
        setAudioBlob(blob);
        setAudioPreviewUrl(preview);
      };

      recorder.start(250);
      setRecording(true);
      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((current) => {
          if (current >= 119) {
            mediaRecorderRef.current?.stop();
            return 120;
          }

          return current + 1;
        });
      }, 1000);
    } catch (caught) {
      stopAudioTracks();
      clearRecordingTimer();
      setRecording(false);
      setError(
        caught instanceof Error
          ? `No se pudo usar el micrófono: ${caught.message}`
          : "No se pudo usar el micrófono.",
      );
    }
  }

  function stopAudioRecording() {
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
    }
  }

  function cancelAudioRecording() {
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stop();
    }

    stopAudioTracks();
    clearRecordingTimer();
    setRecording(false);
    clearAudioDraft();
  }

  async function sendAudioRecording() {
    if (!selected?.session.id || !audioBlob) return;

    setAudioSending(true);
    setError("");

    try {
      const extension = audioBlob.type.includes("mp4")
        ? "m4a"
        : audioBlob.type.includes("ogg")
          ? "ogg"
          : "webm";
      const form = new FormData();
      form.set("sessionId", selected.session.id);
      form.set(
        "audio",
        new File([audioBlob], `audio.${extension}`, {
          type: audioBlob.type || "audio/webm",
        }),
      );

      const response = await fetch("/api/inbox/audio", {
        method: "POST",
        body: form,
      });
      const data = (await readJson(response)) as ApiConversation & {
        message?: string;
      };

      if (!response.ok || !data.ok || !data.conversation) {
        throw new Error(
          data.error || data.message || "No se pudo enviar el audio.",
        );
      }

      setSelected(data.conversation);
      clearAudioDraft();
      setActionMessage("Audio enviado.");
      await loadList(false);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo enviar el audio.",
      );
    } finally {
      setAudioSending(false);
    }
  }

  function clearImageDraft() {
    for (const previewUrl of imagePreviewUrls) {
      URL.revokeObjectURL(previewUrl);
    }

    setImageFiles([]);
    setImagePreviewUrls([]);

    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }
  }

  function removeImageDraft(index: number) {
    const previewUrl = imagePreviewUrls[index];

    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
    }

    setImageFiles((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );
    setImagePreviewUrls((current) =>
      current.filter((_, currentIndex) => currentIndex !== index),
    );

    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }
  }

  function selectImages(files: File[]) {
    if (!files.length) return;

    const allowed = new Set([
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/webp",
    ]);

    const invalidFile = files.find((file) => !allowed.has(file.type));

    if (invalidFile) {
      setError("Formato no permitido. Usa JPG, PNG o WEBP.");
      return;
    }

    const oversizedFile = files.find(
      (file) => file.size > 8 * 1024 * 1024,
    );

    if (oversizedFile) {
      setError(
        `La imagen ${oversizedFile.name || "seleccionada"} supera el límite de 8 MB.`,
      );
      return;
    }

    if (imageFiles.length + files.length > 10) {
      setError("Puedes enviar hasta 10 imágenes por vez.");
      return;
    }

    clearAttachmentDraft();

    setImageFiles((current) => [...current, ...files]);
    setImagePreviewUrls((current) => [
      ...current,
      ...files.map((file) => URL.createObjectURL(file)),
    ]);

    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }

    setQuickReplyOpen(false);
    setError("");
  }

  function clearAttachmentDraft() {
    setAttachmentFile(null);

    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }
  }

  function selectMediaFiles(
    inputFiles?: FileList | File[] | null,
  ) {
    const files = Array.from(inputFiles ?? []).map((file) => {
      // Some desktop drag sources omit MIME but preserve the extension.
      // Only restore formats already supported by the server.
      if (file.type) return file;
      const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
      const mime = ({
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        mp4: "video/mp4",
        "3gp": "video/3gpp",
        pdf: "application/pdf",
        txt: "text/plain",
        mp3: "audio/mpeg",
        m4a: "audio/mp4",
        ogg: "audio/ogg",
        opus: "audio/ogg",
        webm: "audio/webm",
        wav: "audio/wav",
      } as Record<string, string>)[extension];
      return mime
        ? new File([file], file.name, {
            type: mime,
            lastModified: file.lastModified,
          })
        : file;
    });

    if (!files.length) return;

    if (!selected?.session.id) {
      setError("Primero abre la conversación para adjuntar archivos.");
      return;
    }
    if (selected.session.attentionStatus !== "human") {
      setError("Primero toma la conversación como asesor para adjuntar archivos.");
      return;
    }
    if (!canSendMedia) {
      setError("Este usuario no tiene permisos para adjuntar archivos. Revisa el acceso a medios.");
      return;
    }
    if (imageSending || attachmentSending || audioSending || recording) {
      setError("Termina el envío o la grabación actual antes de agregar otro archivo.");
      return;
    }

    const allImages = files.every((file) =>
      file.type.startsWith("image/"),
    );
    if (allImages) {
      selectImages(files);
      return;
    }

    if (files.length > 1) {
      setError(
        "Puedes seleccionar hasta 10 imágenes a la vez. Los videos, audios y documentos se adjuntan uno por uno.",
      );
      return;
    }

    const file = files[0];
    const allowed = new Set([
      "video/mp4",
      "video/3gpp",
      "audio/aac",
      "audio/amr",
      "audio/mpeg",
      "audio/mp3",
      "audio/mp4",
      "audio/ogg",
      "audio/webm",
      "audio/wav",
      "audio/x-wav",
      "application/pdf",
      "text/plain",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ]);

    if (!allowed.has(file.type)) {
      setError(
        "Formato no permitido. Usa JPG, PNG, WEBP, MP4, 3GP, audio compatible, PDF, TXT, DOC, DOCX, XLS o XLSX.",
      );
      return;
    }

    const isAudio = file.type.startsWith("audio/");
    if (isAudio && !canSendAudio) {
      setError("Este usuario no tiene permiso para enviar audios.");
      return;
    }

    const maxBytes = (isAudio ? 12 : 25) * 1024 * 1024;
    if (file.size > maxBytes) {
      setError(
        isAudio
          ? "El audio supera el límite de 12 MB."
          : "El archivo supera el límite de 25 MB.",
      );
      return;
    }

    clearImageDraft();
    setAttachmentFile(file);
    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }
    setQuickReplyOpen(false);
    setError("");
  }

  selectMediaFilesRef.current = selectMediaFiles;

  function handleComposerPaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    // Preserve normal text paste (including links and multiline text).
    // Only take over clipboard operations that genuinely contain files.
    const files = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((item): item is File => item !== null);
    if (!files.length) {
      files.push(...Array.from(event.clipboardData?.files ?? []));
    }
    if (!files.length) return;
    event.preventDefault();
    selectMediaFiles(files);
  }

  async function sendSelectedAttachment() {
    if (!selected?.session.id || !attachmentFile) return;

    const isAudioFile = attachmentFile.type.startsWith("audio/");
    if (isAudioFile && !canSendAudio) {
      setError("Este usuario no tiene permiso para enviar audios.");
      return;
    }
    if (isAudioFile && message.trim()) {
      setError("Envía el texto por separado del audio, o borra el texto antes de enviar el archivo.");
      return;
    }

    setAttachmentSending(true);
    setError("");
    setActionMessage("");

    try {
      const form = new FormData();

      form.set("sessionId", selected.session.id);
      form.set(
        isAudioFile ? "audio" : "file",
        attachmentFile,
        attachmentFile.name || "archivo",
      );

      if (message.trim()) {
        form.set(
          "caption",
          message.trim().slice(0, 1024),
        );
      }

      const response = await fetch(isAudioFile ? "/api/inbox/audio" : "/api/inbox/file", {
        method: "POST",
        body: form,
      });

      const data = (await readJson(response)) as ApiConversation & {
        message?: string;
      };

      if (!response.ok || !data.ok || !data.conversation) {
        throw new Error(
          data.error ||
            data.message ||
            "No se pudo enviar el archivo.",
        );
      }

      setSelected(data.conversation);
      conversationDraftsRef.current[data.conversation.session.id] = "";
      clearAttachmentDraft();
      setMessage("");
      setActionMessage(isAudioFile ? "Audio enviado." : "Archivo enviado.");
      await loadList(false);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo enviar el archivo.",
      );
    } finally {
      setAttachmentSending(false);
    }
  }

  async function sendSelectedImages() {
    if (!selected?.session.id || !imageFiles.length) return;

    setImageSending(true);
    setError("");
    setActionMessage("");

    let sentCount = 0;

    try {
      for (let index = 0; index < imageFiles.length; index += 1) {
        const imageFile = imageFiles[index];
        const form = new FormData();

        form.set("sessionId", selected.session.id);
        form.set(
          "image",
          imageFile,
          imageFile.name || `imagen-${index + 1}.jpg`,
        );

        if (index === 0 && message.trim()) {
          form.set("caption", message.trim().slice(0, 1024));
        }

        const response = await fetch("/api/inbox/image", {
          method: "POST",
          body: form,
        });

        const data = (await readJson(response)) as ApiConversation & {
          message?: string;
        };

        if (!response.ok || !data.ok || !data.conversation) {
          throw new Error(
            data.error ||
              data.message ||
              `No se pudo enviar la imagen ${index + 1}.`,
          );
        }

        sentCount += 1;
        setSelected(data.conversation);
      }

      const totalSent = imageFiles.length;

      conversationDraftsRef.current[selected.session.id] = "";
      clearImageDraft();
      setMessage("");
      setActionMessage(
        totalSent === 1
          ? "Imagen enviada."
          : `${totalSent} imágenes enviadas.`,
      );

      await loadList(false);
    } catch (caught) {
      if (sentCount > 0) {
        for (const previewUrl of imagePreviewUrls.slice(0, sentCount)) {
          URL.revokeObjectURL(previewUrl);
        }

        setImageFiles((current) => current.slice(sentCount));
        setImagePreviewUrls((current) => current.slice(sentCount));

        // El texto ya salió como caption de la primera imagen.
        conversationDraftsRef.current[selected.session.id] = "";
        setMessage("");

        await loadList(false);
      }

      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudieron enviar todas las imágenes.",
      );
    } finally {
      setImageSending(false);
    }
  }

  function formatRecordingTime(seconds: number) {
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;

    return `${minutes}:${String(rest).padStart(2, "0")}`;
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (imageFiles.length) {
      await sendSelectedImages();
      return;
    }

    if (attachmentFile) {
      await sendSelectedAttachment();
      return;
    }

    if (!message.trim()) return;

    await runAction("message");
  }

  useEffect(() => {
    let dragDepth = 0;
    const hasFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files") ||
      Boolean(event.dataTransfer?.files?.length) ||
      Array.from(event.dataTransfer?.items ?? []).some((item) => item.kind === "file");

    const resetDrag = () => {
      dragDepth = 0;
      setDraggingFile(false);
    };

    const handleDragEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (!selected?.session.id) return;
      dragDepth += 1;
      setDraggingFile(true);
    };

    const handleDragOver = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect =
          canSendMedia && selected?.session.attentionStatus === "human"
            ? "copy"
            : "none";
      }
    };

    const handleDragLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDraggingFile(false);
    };

    const handleDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      resetDrag();
      if (!selected?.session.id) {
        setError("Abre primero el chat al que quieres adjuntar el archivo.");
        return;
      }

      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) {
        for (const item of Array.from(event.dataTransfer?.items ?? [])) {
          const file = item.kind === "file" ? item.getAsFile() : null;
          if (file) files.push(file);
        }
      }
      if (files.length) {
        selectMediaFilesRef.current(files);
      } else {
        setError(
          "No se detectó un archivo al arrastrar. Guarda la imagen en tu equipo o cópiala y pégala en el cuadro de mensaje.",
        );
      }
    };

    window.addEventListener("dragenter", handleDragEnter);
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("drop", handleDrop);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);

    return () => {
      window.removeEventListener("dragenter", handleDragEnter);
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("dragleave", handleDragLeave);
      window.removeEventListener("drop", handleDrop);
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [selected?.session.id, selected?.session.attentionStatus, canSendMedia]);

  useEffect(() => {
    if (!audioBlob || recording || audioSending) {
      return;
    }

    const handleEnter = (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void sendAudioRecording();
      }
    };

    window.addEventListener("keydown", handleEnter);

    return () => {
      window.removeEventListener("keydown", handleEnter);
    };
  }, [audioBlob, recording, audioSending, selected?.session.id]);

  useEffect(() => {
    let alive = true;

    async function loadCapabilities() {
      try {
        const response = await fetch("/api/auth/capabilities", {
          cache: "no-store",
        });
        const data = (await response.json()) as {
          ok?: boolean;
          capabilities?: {
            testAgent?: boolean;
            storefront?: boolean;
            manageClients?: boolean;
            sendAudio?: boolean;
            sendTemplates?: boolean;
            useQuickReplies?: boolean;
            sendMedia?: boolean;
          };
        };

        if (alive) {
          const allowed =
            response.ok && data.ok === true && Boolean(data.capabilities);

          setCanTestAgent(allowed && data.capabilities?.testAgent === true);
          setCanOpenStorefront(
            allowed && data.capabilities?.storefront === true,
          );
          setCanManageClients(
            allowed && data.capabilities?.manageClients === true,
          );
          setCanSendAudio(allowed && data.capabilities?.sendAudio === true);
          setCanSendTemplates(
            allowed && data.capabilities?.sendTemplates === true,
          );
          setCanUseQuickReplies(
            allowed && data.capabilities?.useQuickReplies === true,
          );
          setCanSendMedia(
            allowed && data.capabilities?.sendMedia === true,
          );
        }
      } catch {
        if (alive) {
          setCanTestAgent(false);
          setCanOpenStorefront(false);
          setCanManageClients(false);
          setCanSendAudio(false);
          setCanSendTemplates(false);
          setCanUseQuickReplies(false);
          setCanSendMedia(false);
        }
      }
    }

    void loadCapabilities();

    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== "inactive"
      ) {
        mediaRecorderRef.current.stop();
      }

      stopAudioTracks();
      clearRecordingTimer();

      if (audioPreviewUrl) {
        URL.revokeObjectURL(audioPreviewUrl);
      }
    };
  }, [audioPreviewUrl]);

  useEffect(() => {
    void loadIdentityAndPresence();

    const targetSession = new URLSearchParams(window.location.search).get(
      "session",
    );

    if (targetSession) {
      void openConversation(targetSession);
    }
  }, []);

  useEffect(() => {
    if (canUseQuickReplies) {
      void loadQuickReplies();
      return;
    }

    setQuickReplies([]);
    setQuickReplyOpen(false);
  }, [canUseQuickReplies]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(mobileSearch.trim());
    }, 350);

    return () => window.clearTimeout(timer);
  }, [mobileSearch]);

  useEffect(() => {
    if (currentUser?.userId) {
      void loadAdvisorFilters();
    }
  }, [currentUser?.userId]);

  useEffect(() => {
    void loadList(true, { reset: true });

    const lightRefreshVisibleList = () => {
      if (
        document.visibilityState === "visible" &&
        !debouncedSearch.trim()
      ) {
        void loadList(false, {
          lightRefresh: true,
        });
      }
    };

    const fullRefreshVisibleList = () => {
      if (
        document.visibilityState === "visible" &&
        !debouncedSearch.trim()
      ) {
        void loadList(false);
      }
    };

    const lightTimer = window.setInterval(
      lightRefreshVisibleList,
      5000,
    );

    const fullTimer = window.setInterval(
      fullRefreshVisibleList,
      60000,
    );

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        fullRefreshVisibleList();
      }
    };

    window.addEventListener(
      "focus",
      fullRefreshVisibleList,
    );

    document.addEventListener(
      "visibilitychange",
      onVisibilityChange,
    );

    return () => {
      window.clearInterval(lightTimer);
      window.clearInterval(fullTimer);

      window.removeEventListener(
        "focus",
        fullRefreshVisibleList,
      );

      document.removeEventListener(
        "visibilitychange",
        onVisibilityChange,
      );
    };
  }, [filter, debouncedSearch, advisorFilter, allOrder]);

  useEffect(() => {
    const sessionId = selected?.session.id;
    const isInternal =
      selected?.session.context?.internal_test === true;

    if (!sessionId || isInternal) {
      return;
    }

    const refreshVisibleConversation = () => {
      if (document.visibilityState === "visible") {
        // Do not request only messages newer than the last bubble:
        // Meta can update an existing bubble from sent -> delivered -> read.
        // Fetch the latest page and merge it over the previous history.
        void openConversation(sessionId, true);
      }
    };

    const timer = window.setInterval(
      refreshVisibleConversation,
      4000,
    );

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshVisibleConversation();
      }
    };

    window.addEventListener(
      "focus",
      refreshVisibleConversation,
    );
    document.addEventListener(
      "visibilitychange",
      onVisibilityChange,
    );

    return () => {
      window.clearInterval(timer);
      window.removeEventListener(
        "focus",
        refreshVisibleConversation,
      );
      document.removeEventListener(
        "visibilitychange",
        onVisibilityChange,
      );
    };
  }, [
    selected?.session.id,
    selected?.session.context?.internal_test,
  ]);

  const isInternalTest = Boolean(
    selected?.session.context?.internal_test === true,
  );

  const cartLines = useMemo(
    () => (selected ? getCart(selected.session.context) : []),
    [selected],
  );

  const cartTotal = useMemo(
    () =>
      cartLines.reduce(
        (total, line) =>
          total + Number(line.unitPrice ?? 0) * Number(line.quantity ?? 0),
        0,
      ),
    [cartLines],
  );

  const selectedContactTags = selected?.contact?.tags?.join(", ") ?? "";

  useEffect(() => {
    if (!selected) {
      setContactName("");
      setContactTags("");
      setContactNotes("");
      return;
    }

    setContactName(selected.contact?.displayName ?? "");
    setContactTags(selectedContactTags);
    setContactNotes(selected.contact?.notes ?? "");
  }, [
    selected?.session.id,
    selected?.contact?.displayName,
    selected?.contact?.notes,
    selectedContactTags,
  ]);

  const messageFeedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const feed = messageFeedRef.current;

    if (!feed || !selected || loadingChat) {
      return;
    }

    if (preserveScrollOnPrependRef.current) {
      return;
    }

    const sessionChanged =
      autoScrollSessionRef.current !==
      selected.session.id;

    if (sessionChanged) {
      autoScrollSessionRef.current =
        selected.session.id;
      stickToBottomRef.current = true;
    }

    if (
      !sessionChanged &&
      !stickToBottomRef.current
    ) {
      return;
    }

    const frame = requestAnimationFrame(() => {
      feed.scrollTop = feed.scrollHeight;
    });

    return () => cancelAnimationFrame(frame);
  }, [
    selected?.session.id,
    selected?.messages.length,
    loadingChat,
  ]);

  useEffect(() => {
    const feed = messageFeedRef.current;

    if (!feed || !selected?.session.id) {
      return;
    }

    const handleHistoryScroll = () => {
      const distanceFromBottom =
        feed.scrollHeight -
        feed.scrollTop -
        feed.clientHeight;

      stickToBottomRef.current =
        distanceFromBottom <= 140;

      if (
        feed.scrollTop <= 120 &&
        hasOlderMessages &&
        !loadingOlderMessagesRef.current &&
        !loadingChat
      ) {
        void loadOlderMessages();
      }
    };

    feed.addEventListener(
      "scroll",
      handleHistoryScroll,
      { passive: true },
    );

    return () => {
      feed.removeEventListener(
        "scroll",
        handleHistoryScroll,
      );
    };
  }, [
    selected?.session.id,
    hasOlderMessages,
    loadingChat,
  ]);

  useEffect(() => {
    const feed = messageFeedRef.current;

    if (!feed || !selected?.session.id) {
      return;
    }

    const keepHorizontalPosition = () => {
      if (feed.scrollLeft !== 0) {
        feed.scrollLeft = 0;
      }
    };

    feed.scrollLeft = 0;
    feed.addEventListener("scroll", keepHorizontalPosition, { passive: true });

    return () => {
      feed.removeEventListener("scroll", keepHorizontalPosition);
    };
  }, [selected?.session.id]);

  useEffect(() => {
    if (!actionMessage) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setActionMessage("");
    }, 2400);

    return () => window.clearTimeout(timeoutId);
  }, [actionMessage]);

  const quickReplyQuery = message.trimStart().startsWith("/")
    ? message.trimStart().slice(1).toLowerCase()
    : "";

  const visibleQuickReplies =
    canUseQuickReplies &&
    quickReplyOpen &&
    message.trimStart().startsWith("/")
      ? quickReplies
          .filter(
            (reply) =>
              !quickReplyQuery ||
              reply.shortcut.includes(quickReplyQuery) ||
              reply.title.toLowerCase().includes(quickReplyQuery) ||
              reply.category.toLowerCase().includes(quickReplyQuery),
          )
          .slice(0, 7)
      : [];

  async function openStorefront() {
    if (storefrontUrl) {
      window.open(storefrontUrl, "_blank", "noopener,noreferrer");
      return;
    }

    setStorefrontLoading(true);
    setStorefrontError("");

    try {
      const response = await fetch("/api/storefront", {
        cache: "no-store",
      });
      const data = (await readJson(response)) as StorefrontResponse;
      const url =
        typeof data.storefrontUrl === "string" ? data.storefrontUrl.trim() : "";

      if (!response.ok || !data.ok || !url) {
        throw new Error(data.error || "No se pudo abrir la tienda conectada.");
      }

      setStorefrontUrl(url);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (caught) {
      setStorefrontError(
        caught instanceof Error
          ? caught.message
          : "No se pudo abrir la tienda conectada.",
      );
    } finally {
      setStorefrontLoading(false);
    }
  }

  function contactTagNames(value: string): string[] {
    const unique = new Map<string, string>();

    for (const raw of value.split(",")) {
      const name = raw.trim();

      if (!name) continue;

      const key = name.toLocaleLowerCase("es");

      if (!unique.has(key)) {
        unique.set(key, name);
      }
    }

    return Array.from(unique.values());
  }

  function contactTagDefinition(name: string) {
    const normalized = name.trim().toLocaleLowerCase("es");

    return tagDefinitions.find(
      (tag) =>
        tag.name.trim().toLocaleLowerCase("es") === normalized,
    );
  }

  function contactTagColor(name: string): string {
    return contactTagDefinition(name)?.color || "gray";
  }

  function hasContactTag(name: string): boolean {
    const normalized = name.trim().toLocaleLowerCase("es");

    return contactTagNames(contactTags).some(
      (tag) =>
        tag.trim().toLocaleLowerCase("es") === normalized,
    );
  }

  function addContactTag(name: string) {
    const clean = name.trim();

    if (!clean || hasContactTag(clean)) {
      return;
    }

    setContactTags((current) =>
      [...contactTagNames(current), clean].join(", "),
    );
  }

  function removeContactTag(name: string) {
    const normalized = name.trim().toLocaleLowerCase("es");

    setContactTags((current) =>
      contactTagNames(current)
        .filter(
          (tag) =>
            tag.trim().toLocaleLowerCase("es") !== normalized,
        )
        .join(", "),
    );
  }

  function toggleContactTag(name: string) {
    if (hasContactTag(name)) {
      removeContactTag(name);
      return;
    }

    addContactTag(name);
  }

  async function loadContactTags():Promise<ContactTagDefinition[]|null> {
    try {
      const response = await fetch("/api/contact-tags", {
        cache: "no-store",
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        canManageTags?: boolean;
        tags?: ContactTagDefinition[];
      };

      if (!response.ok || !data.ok) {
        setError(
          data.error ||
            `No se pudieron cargar las etiquetas (${response.status}).`,
        );
        setTagDefinitions([]);
        setCanManageTags(false);
        return null;
      }

      const definitions=Array.isArray(data.tags)?data.tags:[];
      setTagDefinitions(definitions);
      setCanManageTags(Boolean(data.canManageTags));
      return definitions;
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudieron cargar las etiquetas.",
      );
      setTagDefinitions([]);
      setCanManageTags(false);
      return null;
    }
  }

  function startEditingTag(tag: ContactTagDefinition) {
    setEditingTagId(tag.id);
    setEditingTagName(tag.name);
    setEditingTagColor(tag.color || "green");
  }

  function cancelEditingTag() {
    setEditingTagId("");
    setEditingTagName("");
    setEditingTagColor("green");
  }

  async function updateContactTag() {
    if (!canManageTags || !editingTagId || !editingTagName.trim() || tagSaving) {
      return;
    }

    setTagSaving(true);
    setError("");

    try {
      const response = await fetch("/api/contact-tags", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "update",
          id: editingTagId,
          name: editingTagName.trim(),
          color: editingTagColor,
          isActive: true,
        }),
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        tag?: ContactTagDefinition;
      };

      if (!response.ok || !data.ok || !data.tag) {
        throw new Error(
          data.error || "No se pudo actualizar la etiqueta.",
        );
      }

      const previousTag = tagDefinitions.find(
        (tag) => tag.id === editingTagId,
      );

      const updatedTag = data.tag;

      setTagDefinitions((current) =>
        current
          .map((tag) =>
            tag.id === updatedTag.id ? updatedTag : tag,
          )
          .sort((left, right) =>
            left.name.localeCompare(right.name, "es", {
              sensitivity: "base",
            }),
          ),
      );

      if (previousTag && hasContactTag(previousTag.name)) {
        setContactTags((current) =>
          contactTagNames(current)
            .map((tag) =>
              tag.trim().toLocaleLowerCase("es") ===
              previousTag.name.trim().toLocaleLowerCase("es")
                ? updatedTag.name
                : tag,
            )
            .join(", "),
        );
      }

      cancelEditingTag();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo actualizar la etiqueta.",
      );
    } finally {
      setTagSaving(false);
    }
  }

  async function deleteContactTag(tag: ContactTagDefinition) {
    if (!canManageTags || tagSaving) {
      return;
    }

    const confirmed = window.confirm(
      `¿Eliminar la etiqueta "${tag.name}"? Se quitará también de los clientes que la tengan.`,
    );

    if (!confirmed) {
      return;
    }

    setTagSaving(true);
    setError("");

    try {
      const response = await fetch("/api/contact-tags", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "delete",
          id: tag.id,
        }),
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        deletedId?: string;
        deletedName?: string;
      };

      if (!response.ok || !data.ok) {
        throw new Error(
          data.error || "No se pudo eliminar la etiqueta.",
        );
      }

      setTagDefinitions((current) =>
        current.filter((item) => item.id !== tag.id),
      );

      setContactTags((current) =>
        contactTagNames(current)
          .filter(
            (item) =>
              item.trim().toLocaleLowerCase("es") !==
              tag.name.trim().toLocaleLowerCase("es"),
          )
          .join(", "),
      );

      if (editingTagId === tag.id) {
        cancelEditingTag();
      }

      setActionMessage(`Etiqueta "${tag.name}" eliminada.`);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo eliminar la etiqueta.",
      );
    } finally {
      setTagSaving(false);
    }
  }

  async function createContactTag() {
    const name = newTagName.trim();

    if (!name || tagSaving) {
      return;
    }

    setTagSaving(true);
    setError("");

    try {
      const response = await fetch("/api/contact-tags", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "create",
          name,
          color: newTagColor,
        }),
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        tag?: ContactTagDefinition;
      };

      if (!response.ok || !data.ok || !data.tag) {
        throw new Error(
          data.error || "No se pudo crear la etiqueta.",
        );
      }

      const createdTag = data.tag;

      setTagDefinitions((current) =>
        [...current, createdTag].sort((left, right) =>
          left.name.localeCompare(right.name, "es", {
            sensitivity: "base",
          }),
        ),
      );

      addContactTag(createdTag.name);
      setNewTagName("");
      setNewTagColor("green");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo crear la etiqueta.",
      );
    } finally {
      setTagSaving(false);
    }
  }

  useEffect(() => {
    void loadContactTags();
  }, []);

  async function saveContactFromInbox(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selected || isInternalTest) return;

    setContactSaving(true);
    setActionMessage("");
    setError("");

    try {
      const response = await fetch("/api/clients", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          canManageClients
            ? {
                action: "update",
                phone: selected.session.customerPhone,
                displayName: contactName,
                tags: contactTags,
                notes: contactNotes,
              }
            : {
                action: "update-tags",
                phone: selected.session.customerPhone,
                tags: contactTags,
              },
        ),
      });

      const data = (await readJson(response)) as {
        ok?: boolean;
        error?: string;
        contact?: Contact;
      };

      if (!response.ok || !data.ok || !data.contact) {
        throw new Error(
          data.error || "No se pudo guardar la ficha del cliente.",
        );
      }

      const savedContact = data.contact;

      setSelected((current) =>
        current && current.session.id === selected.session.id
          ? { ...current, contact: savedContact }
          : current,
      );

      setSessions((current) =>
        current.map((item) =>
          item.id === selected.session.id
            ? { ...item, contact: savedContact }
            : item,
        ),
      );

      setActionMessage("Ficha comercial del cliente guardada.");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "No se pudo guardar la ficha del cliente.",
      );
    } finally {
      setContactSaving(false);
    }
  }

  function chooseQuickReply(reply: QuickReply) {
    const sessionId = selected?.session.id ?? "";

    if (sessionId) {
      conversationDraftsRef.current[sessionId] = reply.body;
    }

    setMessage(reply.body);
    setQuickReplyOpen(false);
  }

  const availableChannels = useMemo(() => {
    const channelMap = new Map<
      ConversationChannel,
      ConnectedChannel
    >();

    for (const item of connectedChannels) {
      channelMap.set(item.channel, item);
    }

    /*
     * También detectamos canales presentes en conversaciones.
     * Esto evita ocultar un canal válido si la consulta de
     * integraciones tarda o tiene una falla temporal.
     */
    for (const session of sessions) {
      const channel = customerChannel(
        session,
        session.contact,
      );

      if (
        channel !== "whatsapp" &&
        channel !== "instagram" &&
        channel !== "messenger"
      ) {
        continue;
      }

      if (!channelMap.has(channel)) {
        channelMap.set(channel, {
          id: `session-${channel}`,
          channel,
          label:
            channel === "instagram"
              ? "Instagram"
              : channel === "messenger"
                ? "Messenger"
                : "WhatsApp",
        });
      }
    }

    const order: ConversationChannel[] = [
      "whatsapp",
      "instagram",
      "messenger",
    ];

    return order
      .map((channel) => channelMap.get(channel))
      .filter(
        (item): item is ConnectedChannel =>
          Boolean(item),
      );
  }, [connectedChannels, sessions]);

  useEffect(() => {
    if (!availableChannels.length) {
      return;
    }

    setChannelFilter((current) =>
      current === "all" || availableChannels.some(
        (item) => item.channel === current,
      )
        ? current
        : availableChannels[0].channel,
    );
  }, [availableChannels]);

  // The selected tab is authoritative even while its network refresh is in flight.
  const activeCount=workload.filter(r=>r.work_state==='active').length;
  const waitingCount=workload.filter(r=>r.work_state==='waiting_customer').length;
  const ownPendingCount=workload.filter(r=>r.work_state==='pending').length;
  const visibleSessions = sessions.filter((session) =>
    (workTab==='all'||workload.some(r=>r.session_id===session.id&&(workTab==='mine'||r.work_state===workTab)) )&&
    (!attentionFilter||getAttentionTag(session)===attentionFilter||session.contact?.tags?.includes(attentionFilter))&&
    matchesInboxFilter(session, filter, advisorFilter) &&
    (categoryFilter === "all" || conversationCategory(session) === categoryFilter),
  );

  const channelSessions = visibleSessions.filter(
    (session) =>
      channelFilter === "all" || customerChannel(session, session.contact) === channelFilter,
  );

  // Use already-loaded history only when it matches the list preview exactly.
  // Never issue a detail request solely to classify a conversation.
  function previousForAttention(session: InboxSession): InboxMessage | undefined {
    if (selected?.session.id !== session.id || !session.lastMessage?.id) return;
    const history = selected.messages;
    const lastIndex = history.findIndex((item) => item.id === session.lastMessage?.id);
    if (lastIndex <= 0 || lastIndex !== history.length - 1) return;
    return history[lastIndex - 1];
  }
  const displayedSessions = (unreadOnly
    ? channelSessions.filter((session)=>effectivePendingCount(session,previousForAttention(session))>0)
    : [...channelSessions]).sort((a,b)=>{
      const recent=Date.parse(b.lastMessageAt)-Date.parse(a.lastMessageAt)||a.id.localeCompare(b.id);
      if(allOrder==='recent') return recent;
      if(allOrder==='oldest') return -recent;
      if(allOrder==='expiry') {
        const expiry=(s:InboxSession)=> {
          if(s.restricted||s.context?.read_only_automation||!s.lastCustomerMessageAt||customerChannel(s,s.contact)==='manual') return Infinity;
          const deadline=Date.parse(s.lastCustomerMessageAt)+86400000;
          return Number.isFinite(deadline)&&deadline>windowNow?deadline:Infinity;
        };
        const da=expiry(a),db=expiry(b);
        if(da!==db)return da-db;
        if(da!==Infinity)return recent;
      }
      if(filter==='ai'&&!unreadOnly&&allOrder==='company') return recent;
      const actionable=(session:InboxSession)=> unreadOnly ? effectivePendingCount(session,previousForAttention(session))>0 :
        needsAdvisorQueue(session) || session.attentionStatus==='human'&&effectivePendingCount(session,previousForAttention(session))>0;
      const aa=actionable(a),bb=actionable(b);
      if(aa!==bb) return aa?-1:1;
      if(!aa) return recent;
      if(queueSettings.prioritizeExpiry&&Boolean(a.queueUrgent)!==Boolean(b.queueUrgent)) return a.queueUrgent?-1:1;
      if((a.queueRank!=null)!==(b.queueRank!=null))return a.queueRank!=null?-1:1;
      if(a.queueRank!=null&&b.queueRank!=null)return a.queueRank-b.queueRank;
      if(queueSettings.mode==='recent') return recent;
      return (Date.parse(queueWaitingSince(a)||a.lastMessageAt)-Date.parse(queueWaitingSince(b)||b.lastMessageAt))||recent;
    });

  const replyTarget=replies.find(r=>r.id!==selected?.session.id&&workload.some(w=>w.session_id===r.id&&w.work_state==='active'));
  const replySession=replyTarget?sessions.find(s=>s.id===replyTarget.id&&!s.restricted):null;
  const nextControl=(inside:boolean)=> replyTarget||activeCount>0||canTakeNext&&queueSettings.takeNextEnabled ? (
    <button className="mw-next" type="button" disabled={takingNext||actionLoading||loadingChat} onClick={()=>void goNext()} aria-label={replyTarget?'Abrir respuesta de cliente':'Tomar siguiente conversación'}>
      {takingNext?'Abriendo…':replyTarget?'Siguiente ('+replies.length+')':inside?'Siguiente →':'Iniciar →'}
    </button>):null;
  const advisorScope = workTab!=='all' ? 'mine' : filter==='ai'?'ai':filter==='waiting'?'waiting':filter==='human'?(advisorFilter===currentUser?.userId?'mine':advisorFilter||'all'):'all';
  function changeAdvisorScope(value:string) {
    setWorkTab('all');
    if(value==='ai'||value==='waiting'){setFilter(value);setAdvisorFilter('');}
    else if(value==='mine'&&currentUser?.userId){setFilter('human');setAdvisorFilter(currentUser.userId);}
    else if(value!=='all'&&viewScope.team){setFilter('human');setAdvisorFilter(value);}
    else {setFilter('all');setAdvisorFilter('');}
  }
  function clearInboxFilters(){
    changeAdvisorScope('all');setChannelFilter('all');setAttentionFilter('');setCategoryFilter('all');setUnreadOnly(false);setAllOrder('company');
  }
  const visibleConversationCount = displayedSessions.length;

  const conversationCountLabel = unreadOnly
    ? `${visibleConversationCount} sin leer`
    : mobileSearch.trim()
      ? `${visibleConversationCount} resultados`
      : `${visibleConversationCount} conversaciones`;

  const showLoadMoreConversations =
    hasMoreSessions &&
    !mobileSearch.trim();

  const selectedWindow = selected
    ? customerServiceWindow(selected.session, selected.contact, windowNow)
    : null;
  const selectedStatus = selected?.session.attentionStatus;
  const readOnlyAutomation =
    selected?.session.context?.read_only_automation === true;
  const showTakeButton =
    !isInternalTest && !readOnlyAutomation && selected?.session.takeAvailable === true;
  const showHumanActions =
    !isInternalTest && !readOnlyAutomation && selectedStatus === "human";

  return (
    <main
      className={`chatpro-shell ${selected ? "mobile-conversation-shell" : ""}`}
    >
      <style>{`
      .mw-workload{padding:6px 10px;display:grid;gap:5px;font-size:12px;border-bottom:1px solid #e7edf0}
      .mw-worktabs{display:flex;gap:4px;flex-wrap:wrap}
      .mw-filter-line{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);align-items:end;gap:6px}
      .mw-filter-line label,.mw-filter-panel label{display:grid;gap:4px;min-width:0;color:#46536a;font-size:12px;font-weight:600}
      .mw-filter-line select,.mw-filter-panel select,.mw-filter-toggle{width:100%;min-width:0;min-height:36px;border:1px solid #dfe5e8;background:#fff;color:#172033;border-radius:8px;padding:6px;font-size:12px}
      .mw-filter-toggle{text-align:left;cursor:pointer;font-weight:600}
      .mw-filter-toggle[aria-expanded=true]{background:#f0f5fa}
      .mw-filter-panel{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:8px 0;max-height:min(40dvh,300px);overflow:auto}
      .mw-filter-panel .mw-filter-check{display:flex;align-items:center;gap:6px;min-height:36px}
      .mw-filter-panel .mw-filter-clear{border:0;background:transparent;color:#1d4f8c;text-align:left;cursor:pointer;font-size:12px}
      .chatpro-shell .conversation-row .avatar{position:relative;overflow:visible}
      .mw1-channel-source-badge{position:absolute;right:-3px;bottom:-3px;min-width:19px;height:19px;display:inline-flex;align-items:center;justify-content:center;padding:0 3px;border:2px solid #fff;border-radius:999px;background:#64748b;color:#fff;font-size:8px;font-weight:800;line-height:1;pointer-events:none}
      .mw1-channel-whatsapp{background:#159b59}.mw1-channel-instagram{background:#a82b86}.mw1-channel-messenger{background:#168aff}
      
      .mw-worktabs button{flex:1;white-space:nowrap;border:1px solid #dfe5e8;background:#fff;color:#253349;border-radius:9px;padding:7px;font-size:11px;cursor:pointer}
      .mw-worktabs button[aria-pressed=true]{background:#ffcf32;border-color:#ffcf32;font-weight:700}
      .mw-tag-overlay{position:fixed;inset:0;z-index:100000;background:#17203366;display:flex;align-items:center;justify-content:center;padding:12px}
      .mw-tag-dialog{background:white;border-radius:15px;width:min(440px,100%);max-height:85dvh;overflow:auto;padding:18px;color:#172033;display:grid;gap:9px}
      .mw-tag-option{background:white;border:1px solid #dfe5e8;border-radius:9px;text-align:left;padding:11px;color:#172033;cursor:pointer}
      .mw-tag-option[aria-pressed=true]{background:#e0f4e6;border-color:#15803d;font-weight:700}
      .mw-next{flex:none;background:#ffcf32;color:#172033;border:0;border-radius:10px;padding:9px 11px;font:600 13px system-ui;min-height:38px;cursor:pointer}
      .mw-next:disabled{opacity:.6}
      .mw-context{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 12px;font-size:12px;background:#fff}
      .mw-context summary{cursor:pointer;font-weight:600}
      .mw-context details[open]{flex:1 1 100%;padding:6px;max-height:120px;overflow:auto}
      .mw-context button{color:#12583f;background:#e2f6eb;font-weight:600;border:0;border-radius:8px;padding:8px;cursor:pointer}
      .mw-note{position:fixed;z-index:9999;top:calc(72px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);padding:10px 16px;background:#15283c;color:white;border-radius:12px;font-size:14px;width:max-content;max-width:90vw}
      @media(max-width:850px){
      html[data-mw1-unified-channels="all"] .chatpro-shell .conversation-row .conversation-summary::after{display:none!important}
      .chatpro-shell .conversation-row .avatar{overflow:visible!important}
      .chatpro-shell .conversation-row .avatar img{border-radius:50%}
      .chatpro-shell .mw1-mobile-channel-control{margin-top:2px}
      .chatpro-shell .mw1-mobile-channel-control select{height:34px;font-size:13px}
      .chatpro-shell .list-panel-heading{padding:calc(8px + env(safe-area-inset-top, 0px)) 12px 8px!important;min-height:0!important;gap:6px!important}
      .mw-filter-line select,.mw-filter-panel select,.mw-filter-toggle{font-size:16px;min-height:40px}
      .chatpro-shell .list-panel-heading h2{font-size:20px!important}
      .chatpro-shell .list-panel-heading p,.chatpro-shell .mobile-list-eyebrow{display:none!important}
      .chatpro-shell .conversation-row{padding:9px 10px!important;min-height:0!important}
      .chatpro-shell .conversation-summary{gap:3px!important}
      .chatpro-shell .conversation-assignment{max-width:43%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .chatpro-shell .chat-heading-copy{min-width:0;flex:1;overflow:hidden}
      .chatpro-shell .chat-heading-copy h2,.chatpro-shell .chat-subtitle{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .chatpro-shell .chat-identity{min-width:0;gap:4px!important}
      .chatpro-shell .mobile-chat-avatar{display:none!important}
      .chatpro-shell .filter-row{padding:5px 10px!important;gap:6px!important}
      .chatpro-shell .filter-chip{padding:6px 10px!important;min-height:32px!important}
      .chatpro-shell .conversation-search{margin:5px 10px!important;min-height:36px!important}
      }`}</style>
      {waitingForNext?<div className="mw-tag-overlay"><section className="mw-tag-dialog" role="dialog" aria-modal="true" aria-label="Esperando siguiente conversación">
        <strong>Esperando la siguiente conversación</strong>
        <span>No hay otro chat activo compatible en este momento. Cuando te asignen uno, se abrirá automáticamente.</span>
        <button type="button" className="mw-next" onClick={()=>setWaitingForNext(false)}>Volver a bandeja</button>
      </section></div>:null}
      {closeDialog?<div className="mw-tag-overlay"><section className="mw-tag-dialog" role="dialog" aria-modal="true" aria-label="Resultado de la conversación">
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}><strong>Finalizar conversación</strong><button type="button" onClick={()=>finishClosureDialog(false)} aria-label="Cancelar">×</button></div>
        <span>{closeDialog.name}</span>
        <strong>Resultado de atención</strong>
        {([{value:'resolved',label:'Solucionado'},{value:'not_resolved',label:'No solucionado · devolver a pendientes'},{value:'no_response',label:'Cliente no respondió'},{value:'not_interested',label:'No interesado'}]).map(o=><button key={o.value} type="button" className="mw-tag-option" aria-pressed={closeOutcome===o.value} onClick={()=>setCloseOutcome(o.value)}>{o.label}</button>)}
        {closeCatalog===null&&!closeCatalogError?<span role="status">Cargando etiquetas de tu empresa…</span>:null}
        {closeCatalogError?<button type="button" onClick={()=>void refreshClosureCatalog()}>No se pudieron cargar las etiquetas. Reintentar</button>:null}
        {closeCatalog&&closeCatalog.length>0?<label>Etiqueta de cierre<select aria-label="Etiqueta de cierre" value={closeTag} onChange={e=>setCloseTag(e.target.value)} style={{width:'100%',minHeight:42,border:'1px solid #dfe5e8',borderRadius:8,padding:6,fontSize:16}}><option value="">Selecciona una etiqueta</option>{closeCatalog.map(t=><option key={t.id} value={t.name}>{t.name}</option>)}</select></label>:null}
        {closeCatalog&&closeCatalog.length===0?<small>Se guardará el resultado como etiqueta de cierre hasta que la empresa cree sus propias etiquetas.</small>:null}
        <button type="button" className="mw-next" disabled={!closeOutcome||!closeCatalog||Boolean(closeCatalog.length&&!closeTag)} onClick={()=>finishClosureDialog(true)}>{closeOutcome==='not_resolved'?'Guardar pendiente y siguiente':'Finalizar y siguiente →'}</button>
      </section></div>:null}
      {tagDialog?<div className="mw-tag-overlay"><section className="mw-tag-dialog" role="dialog" aria-modal="true" aria-label="Etiqueta de atención">
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}><strong>Etiqueta de atención</strong><button type="button" disabled={tagBusy} onClick={()=>dismissTag(false)} aria-label="Cancelar">×</button></div>
        <span>{tagDialog.name}</span>
        {tagCatalogLoading?<span role="status">Cargando etiquetas de la empresa…</span>:null}
        {tagCatalogReady?tagDefinitions.filter(t=>t.isActive).map(tag=><button key={tag.id} type="button" className="mw-tag-option" aria-pressed={tagChoice===tag.name} disabled={tagBusy} onClick={()=>setTagChoice(tag.name)}><span className={`contact-tag-chip contact-tag-color-${tag.color}`}>{tag.name}</span></button>):null}
        {tagError?<span role="alert" style={{color:'#b42318'}}>{tagError}</span>:null}
        {!tagCatalogLoading&&(!tagCatalogReady||tagError)?<button type="button" disabled={tagBusy} onClick={()=>void refreshAttentionCatalog()}>Actualizar etiquetas</button>:null}
        {tagCatalogReady&&!tagDefinitions.some(t=>t.isActive)?<><span>Esta empresa no tiene etiquetas activas. Un administrador puede crearlas en Configuración → Cola de atención.</span><button type="button" className="mw-next" onClick={()=>dismissTag(true)}>Continuar sin etiqueta</button></>:<button type="button" className="mw-next" disabled={!tagCatalogReady||!tagChoice||tagBusy||tagCatalogLoading} onClick={()=>void saveAttentionTag()}>{tagBusy?'Guardando…':'Guardar y continuar'}</button>}
      </section></div>:null}
      {queueNote?<div className="mw-note" role="status">{queueNote}</div>:null}
      <AppSidebar
        companyName={currentUser?.companyName ?? "Empresa"}
        hideMobileNavigation={Boolean(selected)}
        beforeNavigate={beforeSidebarNavigate}
      />

      <section className="workspace">
        <header className="workspace-header">
          <div>
            <p className="eyebrow">Bandeja unificada</p>
            <h1>Conversaciones</h1>
          </div>
          <div className="advisor-presence">
            <span className={`presence-dot ${presence?.status ?? "offline"}`} />
            <div className="advisor-presence-copy">
              <b>{currentUser?.fullName ?? "Cargando usuario…"}</b>
              <small>{currentUser?.roleName ?? "Asesor"}</small>
            </div>
            <select
              value={presence?.status ?? "offline"}
              disabled={presenceLoading || !currentUser}
              onChange={(event) =>
                void changePresence(event.target.value as AdvisorStatus)
              }
            >
              {Object.entries(advisorStatusLabel).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </header>

        {error ? <div className="error-banner">{error}</div> : null}
        {actionMessage ? (
          <div className="success-banner">{actionMessage}</div>
        ) : null}

        {transferOpen ? (
          <div
            className="transfer-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !transferLoading) {
                setTransferOpen(false);
              }
            }}
          >
            <section
              className="transfer-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="transfer-dialog-title"
            >
              <div className="transfer-dialog-heading">
                <div>
                  <p className="eyebrow">Transferencia</p>
                  <h2 id="transfer-dialog-title">Transferir conversación</h2>
                </div>
                <button
                  type="button"
                  aria-label="Cerrar"
                  disabled={transferLoading}
                  onClick={() => setTransferOpen(false)}
                >
                  ×
                </button>
              </div>

              <p className="transfer-dialog-copy">
                El nuevo asesor podrá ver inmediatamente todo el historial y
                responder. Tú dejarás de tener acceso a esta conversación.
              </p>

              {transferTargets.length ? (
                <label className="transfer-field">
                  <span>Nuevo asesor</span>
                  <select
                    value={transferTargetUserId}
                    disabled={transferLoading}
                    onChange={(event) =>
                      setTransferTargetUserId(event.target.value)
                    }
                  >
                    {transferTargets.map((target) => (
                      <option key={target.userId} value={target.userId}>
                        {target.fullName} · {target.roleName}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="transfer-empty">
                  No hay otro asesor activo con permisos para recibir esta
                  conversación.
                </p>
              )}

              <div className="transfer-dialog-actions">
                <button
                  className="button quiet"
                  type="button"
                  disabled={transferLoading}
                  onClick={() => setTransferOpen(false)}
                >
                  Cancelar
                </button>
                <button
                  className="button primary"
                  type="button"
                  disabled={transferLoading || !transferTargetUserId}
                  onClick={() => void confirmTransfer()}
                >
                  {transferLoading
                    ? "Transfiriendo…"
                    : "Confirmar transferencia"}
                </button>
              </div>
            </section>
          </div>
        ) : null}

        {templateOpen ? (
          <div
            className="transfer-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !templateLoading) {
                setTemplateOpen(false);
              }
            }}
          >
            <section
              className="transfer-dialog template-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="template-dialog-title"
            >
              <div className="transfer-dialog-heading">
                <div>
                  <p className="eyebrow">WhatsApp</p>
                  <h2 id="template-dialog-title">
                    Preparar plantilla aprobada
                  </h2>
                </div>
                <button
                  type="button"
                  aria-label="Cerrar"
                  disabled={templateLoading}
                  onClick={() => setTemplateOpen(false)}
                >
                  ×
                </button>
              </div>

              <p className="transfer-dialog-copy">
                Revisa el contenido y completa las variables. En este bloque la
                plantilla quedará preparada, pero no será enviada.
              </p>

              {templateLoading ? (
                <p className="transfer-empty">Cargando plantillas aprobadas…</p>
              ) : templateError && !whatsappTemplates.length ? (
                <p className="error-banner">{templateError}</p>
              ) : !whatsappTemplates.length ? (
                <p className="transfer-empty">
                  Esta empresa no tiene plantillas aprobadas disponibles.
                </p>
              ) : (
                (() => {
                  const currentTemplate =
                    whatsappTemplates.find(
                      (template) => template.id === selectedTemplateId,
                    ) ??
                    whatsappTemplates[0] ??
                    null;

                  if (!currentTemplate) return null;

                  const variableKeys =
                    whatsappTemplateVariableKeys(currentTemplate);
                  const usageLabels = whatsappTemplateUsageLabels(
                    currentTemplate.id,
                    whatsappTemplateBindings,
                    whatsappTemplateEvents,
                  );

                  return (
                    <>
                      <label className="transfer-field">
                        <span>Plantilla</span>
                        <select
                          value={currentTemplate.id}
                          disabled={templateLoading}
                          onChange={(event) =>
                            selectWhatsappTemplate(event.target.value)
                          }
                        >
                          {whatsappTemplates.map((template) => (
                            <option key={template.id} value={template.id}>
                              {template.name} · {template.language}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div
                        style={{
                          display: "grid",
                          gap: 8,
                          padding: 14,
                          border: "1px solid rgba(148, 163, 184, 0.28)",
                          borderRadius: 14,
                          background: "rgba(15, 23, 42, 0.04)",
                        }}
                      >
                        <strong>Vista previa</strong>
                        <p
                          style={{
                            margin: 0,
                            whiteSpace: "pre-wrap",
                            lineHeight: 1.55,
                          }}
                        >
                          {renderWhatsappTemplatePreview(
                            currentTemplate,
                            templateVariables,
                          )}
                        </p>

                        <small>
                          Categoría:{" "}
                          {currentTemplate.category || "Sin categoría"}
                        </small>

                        {usageLabels.length ? (
                          <small>
                            Uso configurado: {usageLabels.join(" · ")}
                          </small>
                        ) : (
                          <small>
                            Sin automatización asignada. Puede prepararse
                            manualmente desde esta conversación.
                          </small>
                        )}
                      </div>

                      {variableKeys.length ? (
                        <div
                          style={{
                            display: "grid",
                            gap: 12,
                            marginTop: 14,
                          }}
                        >
                          {variableKeys.map((key) => (
                            <label className="transfer-field" key={key}>
                              <span>
                                Variable {"{{"}
                                {key}
                                {"}}"}
                              </span>
                              <input
                                value={templateVariables[key] ?? ""}
                                disabled={templateLoading}
                                placeholder={`Valor para la variable ${key}`}
                                onChange={(event) =>
                                  setTemplateVariables((current) => ({
                                    ...current,
                                    [key]: event.target.value,
                                  }))
                                }
                              />
                            </label>
                          ))}
                        </div>
                      ) : (
                        <p className="transfer-empty">
                          Esta plantilla no requiere variables.
                        </p>
                      )}

                      {templateError ? (
                        <p className="error-banner">{templateError}</p>
                      ) : null}
                    </>
                  );
                })()
              )}

              <div className="transfer-dialog-actions">
                <button
                  className="button quiet"
                  type="button"
                  disabled={templateLoading}
                  onClick={() => setTemplateOpen(false)}
                >
                  Cancelar
                </button>
                <button
                  className="button primary"
                  type="button"
                  disabled={
                    templateLoading ||
                    !whatsappTemplates.length ||
                    !selectedTemplateId
                  }
                  onClick={prepareWhatsappTemplate}
                >
                  Dejar preparada
                </button>
              </div>
            </section>
          </div>
        ) : null}

        <div
          className={`inbox-layout ${
            selected ? "mobile-chat-open" : "mobile-list-open"
          }`}
        >
          <section className="conversation-list-panel">
            <div className="list-panel-heading">
              <div>
                <p className="mobile-list-eyebrow">Bandeja</p>
                <h2>Chats</h2>
                <p>
                  {loadingList
                    ? "Actualizando…"
                    : `${visibleSessions.length} conversaciones`}
                </p>
              </div>
              {!selected?nextControl(false):null}
              <button
                className="refresh-button"
                type="button"
                onClick={() => void loadList(true, { reset: true })}
                aria-label="Actualizar conversaciones"
                title="Actualizar conversaciones"
              >
                ↻
              </button>
            </div>

            <div className="mw-workload">
              <strong title={`${queueSettings.activeLimit} cupos automáticos + 3 manuales de excepción`}>{activeCount}/{queueSettings.activeLimit+3} activos</strong>
              <div className="mw-worktabs">{([{key:'active',name:'Activos '+activeCount},{key:'waiting_customer',name:'En espera '+waitingCount},{key:'pending',name:'Pendientes '+ownPendingCount}] as const).map(t=><button key={t.key} type="button" aria-pressed={workTab===t.key} onClick={()=>{if(workTab===t.key){changeAdvisorScope('all');return;}setWorkTab(t.key);setFilter('all');setAdvisorFilter('');}}>{t.name}</button>)}</div>
              <div className="mw-filter-line">
                <label>Asesor<select value={advisorScope} onChange={e=>changeAdvisorScope(e.target.value)} aria-label="Filtrar por asesor">
                  <option value="all">Todos permitidos</option>
                  {currentUser?.userId&&(viewScope.own||workload.length>0)?<option value="mine">Mis chats</option>:null}
                  {viewScope.ai?<option value="ai">IA atendiendo</option>:null}
                  {viewScope.waiting?<option value="waiting">Pendientes sin asignar</option>:null}
                  {viewScope.team?advisorFilters.filter(a=>a.userId!==currentUser?.userId).map(a=><option key={a.userId} value={a.userId}>{a.fullName}</option>):null}
                </select></label>
                <label>Orden y filtros<button type="button" className="mw-filter-toggle" aria-expanded={showOrder} aria-controls="mw-inbox-filters" onClick={()=>setShowOrder(v=>!v)}>{inboxOrderLabels[allOrder]} {showOrder?'▴':'▾'}{(attentionFilter||categoryFilter!=='all'||channelFilter!=='all'||unreadOnly)?' •':''}</button></label>
              </div>
              {showOrder?<div className="mw-filter-panel" id="mw-inbox-filters">
                <label>Orden<select aria-label="Orden de la bandeja" value={allOrder} onChange={e=>setAllOrder(e.target.value as InboxOrder)}>{Object.entries(inboxOrderLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
                <label>Canal<select aria-label="Canal" value={channelFilter} onChange={e=>setChannelFilter(e.target.value as ConversationChannel|'all')}><option value="all">Todos los canales</option>{availableChannels.map(i=><option key={i.channel} value={i.channel}>{i.label}</option>)}</select></label>
                <label>Etiqueta<select aria-label="Filtrar por etiqueta" value={attentionFilter} onChange={e=>setAttentionFilter(e.target.value)}><option value="">Todas las etiquetas</option>{[...new Set([...tagDefinitions.filter(t=>t.isActive).map(t=>t.name),...workload.flatMap(r=>r.attention_tag?[r.attention_tag]:[]),...sessions.flatMap(r=>getAttentionTag(r)?[getAttentionTag(r)]:[])])].map(t=><option key={t} value={t}>{t}{tagDefinitions.some(d=>d.isActive&&d.name===t)?'':' (histórica)'}</option>)}</select></label>
                <label>Categoría<select aria-label="Categoría" value={categoryFilter} onChange={e=>setCategoryFilter(e.target.value as ConversationCategory)}><option value="all">Todas</option><option value="sales">Ventas</option><option value="service">Servicio</option><option value="other">Otros</option><option value="unclassified">Sin clasificar</option></select></label>
                <label className="mw-filter-check"><input type="checkbox" checked={unreadOnly} onChange={e=>setUnreadOnly(e.target.checked)}/> Solo sin leer</label>
                <button className="mw-filter-clear" type="button" onClick={clearInboxFilters}>Limpiar filtros</button>
              </div>:null}
            </div>
            <label className="conversation-search">
              <span aria-hidden="true">⌕</span>
              <input
                type="search"
                value={mobileSearch}
                onChange={(event) => setMobileSearch(event.target.value)}
                placeholder="Buscar por nombre, número o mensaje"
                aria-label="Buscar por nombre, número o mensaje"
                autoComplete="off"
              />
            </label>

            <div className="conversation-list">
              {!loadingList && !displayedSessions.length ? (
                <div className="empty-list">
                  {mobileSearch.trim()
                    ? "No encontramos chats con esa búsqueda."
                    : "Aún no hay chats en este filtro."}
                </div>
              ) : null}
              {displayedSessions.map((session) => {
                const customerName = customerLabel(
                  session.customerPhone,
                  session.contact,
                );

                const serviceWindow = customerServiceWindow(session, session.contact, windowNow);
                const previous = previousForAttention(session);
                const operationalStatus = classifyAttention(session, previous);
                const visiblePending = effectivePendingCount(session, previous);
                const waitSince=queueWaitingSince(session);
                const waitMinutes=waitSince?Math.max(0,(windowNow-Date.parse(waitSince))/60000):0;
                const showWait=waitSince && (needsAdvisorQueue(session)||visiblePending>0&&(session.attentionStatus==='human'||unreadOnly));
                const assignmentLabel =
                  session.context?.read_only_automation === true
                    ? "Solo historial de automatizaciones"
                    : operationalStatus === "awaiting-customer"
                    ? "Esperando al cliente"
                    : operationalStatus === "resolved" && session.attentionStatus !== "closed"
                    ? "Atención resuelta"
                    : session.attentionStatus === "ai"
                    ? session.takeAvailable
                      ? "Atendido por IA · disponible"
                      : "Atendido por IA"
                    : session.attentionStatus === "human"
                      ? `${
                          session.assignedToName || "asesor"
                        }`
                      : session.attentionStatus === "waiting"
                        ? "Pendiente de asesor"
                        : "Chat finalizado";

                return (
                  <button
                    key={session.id}
                    type="button"
                    className={`conversation-row status-${session.attentionStatus} ${
                      openingSessionId
                        ? openingSessionId === session.id
                          ? "selected"
                          : ""
                        : selected?.session.id === session.id
                          ? "selected"
                          : ""
                    } ${visiblePending > 0 ? "has-pending" : ""} ${
                      session.restricted ? "restricted-search-result" : ""
                    } ${serviceWindow ? `service-window-${serviceWindow.tone}` : ""}`}
                    onClick={() => {
                      if (session.restricted && !session.takeAvailable) {
                        setActionMessage(
                          session.assignedToName
                            ? `Este chat está siendo atendido por ${session.assignedToName}. Solicita que te lo transfiera para poder abrirlo.`
                            : session.attentionStatus === "ai"
                              ? "Este chat está siendo atendido por la IA."
                              : "No tienes permiso para abrir este chat.",
                        );
                        return;
                      }

                      if (
                        openingSessionIdRef.current === session.id ||
                        (!openingSessionIdRef.current &&
                          selected?.session.id === session.id)
                      ) {
                        return;
                      }

                      void navigateToConversation(session.id);
                    }}
                  >
                    <span className="avatar" aria-hidden="true">
                      {customerProfilePictureUrl(session) ? (
                        <img
                          src={customerProfilePictureUrl(session)}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        customerInitials(
                          session.customerPhone,
                          session.contact,
                        )
                      )}
                      <span className={`mw1-channel-source-badge mw1-channel-${customerChannel(session,session.contact)}`} title={customerChannelLabel(session,session.contact)}>{customerChannel(session,session.contact)==='instagram'?'IG':customerChannel(session,session.contact)==='messenger'?'M':customerChannel(session,session.contact)==='manual'?'C':'WA'}</span>
                    </span>

                    <span className="conversation-summary">
                      <span className="conversation-topline">
                        <strong title={customerName}>{customerName}</strong>
                        <time>{formatDate(session.lastMessageAt)}</time>
                      </span>

                      <span className="conversation-preview">
                        {session.restricted
                          ? "Conversación encontrada · historial restringido"
                          : session.lastMessage?.message ||
                            (session.lastCustomerMessageAt?"Ver mensaje en el historial":"Sin vista previa")}
                      </span>

                      {getAttentionTag(session)?<span title="Etiqueta de atención" style={{fontSize:11,color:'#17663c',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{getAttentionTag(session)}</span>:null}
                      {showWait && waitSince && !serviceWindow ? <span style={{fontSize:11,fontWeight:600,color:waitMinutes>=720?'#b42318':waitMinutes>=180?'#a34b00':waitMinutes>=60?'#855700':'#24734a'}} title={`Primer mensaje pendiente: ${formatDate(waitSince)}`}>
                        Espera {waitLabel(waitSince)}
                      </span>:null}
                      <span className="conversation-bottomline">
                        <span
                          className={`conversation-assignment ${session.attentionStatus}`}
                        >
                          <span
                            className="conversation-status-dot"
                            aria-hidden="true"
                          />
                          {assignmentLabel}
                        </span>

                        <span
                          className={`conversation-category ${conversationCategory(
                            session,
                          )}`}
                          title={`Área: ${conversationAreaName(session) || "Sin clasificar"}`}
                        >
                          {conversationCategoryLabel(session)}
                        </span>

                        {visiblePending > 0 ? (
                          <span
                            className="conversation-pending-count"
                            aria-label={`${visiblePending} mensajes pendientes`}
                            title={`${visiblePending} mensajes pendientes`}
                          >
                            {visiblePending > 99 ? "99+" : visiblePending}
                          </span>
                        ) : null}
                      </span>
                      {serviceWindow ? (
                        <span className={`service-window-badge ${serviceWindow.tone}`}
                          title={serviceWindow.detail}>
                          {serviceWindow.label}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}

              {showLoadMoreConversations ? (
                <div className="conversation-load-more-wrap">
                  <button
                    className="conversation-load-more"
                    type="button"
                    disabled={loadingMoreSessions}
                    onClick={() =>
                      void loadList(false, {
                        append: true,
                      })
                    }
                  >
                    {loadingMoreSessions
                      ? "Cargando…"
                      : "Cargar 20 conversaciones más"}
                  </button>
                </div>
              ) : null}
            </div>
          </section>

          <section className="chat-panel">
            {!selected ? (
              <div className="chat-placeholder">
                <div className="placeholder-orb">◔</div>
                <h2>Abre una conversación</h2>
                <p>
                  Desde aquí podrás ver el historial, tomar el chat y responder
                  como asesor.
                </p>
              </div>
            ) : (
              <>
                <header className="chat-header">
                  <div className="chat-identity">
                    <button
                      className="mobile-back-button"
                      type="button"
                      onClick={() => void leaveChat()}
                      aria-label="Volver a la lista de chats"
                      title="Volver a chats"
                    >
                      ‹
                    </button>
                    <span
                      className="mobile-chat-avatar chat-profile-avatar"
                      aria-hidden="true"
                    >
                      {customerProfilePictureUrl(selected.session) ? (
                        <img
                          src={customerProfilePictureUrl(selected.session)}
                          alt=""
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        customerInitials(
                          selected.session.customerPhone,
                          selected.contact,
                        )
                      )}
                    </span>
                    <div className="chat-heading-copy">
                      <p className="eyebrow">
                        {isInternalTest
                          ? "Prueba interna · no envía mensajes externos"
                          : customerChannelLabel(
                              selected.session,
                              selected.contact,
                            )}
                      </p>
                      <h2>
                        {isInternalTest
                          ? `Probar a ${selected.company.name}`
                          : customerLabel(
                              selected.session.customerPhone,
                              selected.contact,
                            )}
                      </h2>
                      <p className="chat-subtitle">
                        {isInternalTest
                          ? "Conversación real con el agente y las integraciones de esta empresa."
                          : readOnlyAutomation
                            ? "Historial de notificaciones de WhatsApp · solo lectura"
                            : `${statusLabel[selected.session.attentionStatus]}${selected.session.assignedToName ? ` · ${selected.session.assignedToName}` : ""}`}
                      </p>
                    </div>

                    {nextControl(true)}
                    <div className="mobile-chat-menu-wrap">
                      <button
                        className="mobile-chat-menu-button"
                        type="button"
                        aria-label="Abrir acciones de la conversación"
                        aria-expanded={mobileActionsOpen}
                        onClick={() =>
                          setMobileActionsOpen((current) => !current)
                        }
                      >
                        <span aria-hidden="true">⋮</span>
                      </button>

                      {mobileActionsOpen ? (
                        <>
                          <button
                            className="mobile-chat-menu-backdrop"
                            type="button"
                            aria-label="Cerrar acciones"
                            onClick={() => setMobileActionsOpen(false)}
                          />
                          <div
                            className="mobile-chat-menu-popover"
                            role="menu"
                            aria-label="Acciones de la conversación"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setMobileActionsOpen(false);
                                void beforeSidebarNavigate('/clientes').then(ok=>{if(ok)window.location.assign("/clientes")});
                              }}
                            >
                              Ir a Clientes
                            </button>

                            {isInternalTest ? (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={internalTestLoading}
                                onClick={() => {
                                  setMobileActionsOpen(false);
                                  void startInternalTest();
                                }}
                              >
                                {internalTestLoading
                                  ? "Reiniciando…"
                                  : "Nueva prueba"}
                              </button>
                            ) : null}

                            {!isInternalTest &&
                            canSendTemplates &&
                            !readOnlyAutomation &&
                            selected.historyRestricted !== true ? (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={templateLoading}
                                onClick={() => {
                                  setMobileActionsOpen(false);
                                  void openWhatsappTemplateDialog();
                                }}
                              >
                                {templateLoading
                                  ? "Cargando plantillas…"
                                  : "Usar plantilla"}
                              </button>
                            ) : null}

                            {showTakeButton ? (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={actionLoading}
                                onClick={() => {
                                  setMobileActionsOpen(false);
                                  void runAction("take");
                                }}
                              >
                                {actionLoading
                                  ? "Tomando…"
                                  : "Tomar conversación"}
                              </button>
                            ) : null}

                            {showHumanActions ? (
                              <>
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={actionLoading}
                                  onClick={() => {
                                    setMobileActionsOpen(false);
                                    void runAction("resume_ai");
                                  }}
                                >
                                  Devolver a IA
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={actionLoading || transferLoading}
                                  onClick={() => {
                                    setMobileActionsOpen(false);
                                    void openTransferDialog();
                                  }}
                                >
                                  Transferir conversación
                                </button>
                                <button
                                  className="danger"
                                  type="button"
                                  role="menuitem"
                                  disabled={actionLoading}
                                  onClick={() => {
                                    setMobileActionsOpen(false);
                                    void runAction("close");
                                  }}
                                >
                                  Finalizar conversación
                                </button>
                              </>
                            ) : null}

                            {!isInternalTest &&
                            selected.session.attentionStatus === "closed" ? (
                              <span className="mobile-chat-menu-status">
                                Conversación en historial
                              </span>
                            ) : null}
                          </div>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="chat-actions">
                    {isInternalTest ? (
                      <button
                        className="button quiet"
                        type="button"
                        disabled={internalTestLoading}
                        onClick={() => void startInternalTest()}
                      >
                        {internalTestLoading ? "Reiniciando…" : "Nueva prueba"}
                      </button>
                    ) : null}

                    {!isInternalTest &&
                    canSendTemplates &&
                    !readOnlyAutomation &&
                    selected.historyRestricted !== true ? (
                      <button
                        className="button quiet"
                        type="button"
                        disabled={templateLoading}
                        onClick={() => void openWhatsappTemplateDialog()}
                      >
                        {templateLoading ? "Cargando plantillas…" : "Plantilla"}
                      </button>
                    ) : null}
                    {showTakeButton ? (
                      <button
                        className="button primary"
                        type="button"
                        disabled={actionLoading}
                        onClick={() => void runAction("take")}
                      >
                        {actionLoading ? "Tomando…" : "Tomar conversación"}
                      </button>
                    ) : null}
                    {showHumanActions ? (
                      <>
                        <button
                          className="button quiet"
                          type="button"
                          disabled={actionLoading}
                          onClick={() => void runAction("resume_ai")}
                        >
                          {actionLoading ? "Actualizando…" : "Devolver a IA"}
                        </button>
                        <button
                          className="button quiet"
                          type="button"
                          disabled={actionLoading || transferLoading}
                          onClick={() => void openTransferDialog()}
                        >
                          {transferLoading
                            ? "Cargando…"
                            : "Transferir conversación"}
                        </button>
                        <button
                          className="button quiet"
                          type="button"
                          disabled={actionLoading}
                          onClick={() => void runAction("close")}
                        >
                          {actionLoading
                            ? "Finalizando…"
                            : "Finalizar conversación"}
                        </button>
                      </>
                    ) : null}
                    {!isInternalTest &&
                    selected.session.attentionStatus === "closed" ? (
                      <span className="history-badge">
                        {readOnlyAutomation ? "Solo lectura · automatizaciones" : "En historial"}
                      </span>
                    ) : null}
                  </div>
                </header>

                <div className="mw-context">
                  {showHumanActions&&selected.session.assignedToUserId===currentUser?.userId?<button type="button" onClick={()=>void showTagDialog()} title="Cambiar etiqueta de atención">🏷 {getAttentionTag(selected.session)||'Etiquetar'}</button>:null}
                  {selectedWindow?<details key={'clock'+selected.session.id} className={'service-window-badge '+selectedWindow.tone}><summary>{selectedWindow.label}</summary>{selectedWindow.detail}</details>:null}
                  <div role="status" aria-live="polite">{replyTarget?<button type="button" disabled={takingNext||loadingChat} onClick={()=>void goNext()}>{replySession?customerLabel(replySession.customerPhone,replySession.contact):'Un cliente'} respondió · Abrir →</button>:null}</div>
                {(() => {
                  const handoff = readHandoff(selected.session.context);

                  if (
                    !handoff ||
                    (selected.session.attentionStatus !== "human" &&
                      selected.session.attentionStatus !== "waiting")
                  ) {
                    return null;
                  }

                  const handoffText = (
                    handoff.summary ||
                    handoff.reason ||
                    "Revisa el último mensaje del cliente."
                  ).slice(0, 180);

                  return (
                    <details key={selected.session.id}><summary>Resumen IA</summary><div>{handoffText}</div></details>
                  );
                })()}

                </div>
                {draggingFile ? (
                  <div className="wa-file-drop-overlay">
                    <div>
                      <span aria-hidden="true">📎</span>
                      <strong>
                        {selected?.session.attentionStatus !== "human"
                          ? "Toma la conversación para adjuntar"
                          : !canSendMedia
                            ? "Sin permiso para adjuntar archivos"
                            : "Suelta aquí para adjuntar"}
                      </strong>
                      <small>
                        Imágenes (hasta 10), video, audio o documento
                      </small>
                    </div>
                  </div>
                ) : null}

                <div className="message-feed" ref={messageFeedRef} onPointerDown={engageAttentionVisit} onWheel={engageAttentionVisit} onKeyDown={engageAttentionVisit}>
                  {loadingChat ? (
                    <p className="feed-loading">Abriendo historial…</p>
                  ) : null}

                  {!loadingChat && loadingOlderMessages ? (
                    <p className="feed-loading">
                      Cargando mensajes anteriores…
                    </p>
                  ) : null}
                  {!loadingChat && !selected.messages.length ? (
                    <p className="feed-loading">
                      {isInternalTest
                        ? "Escribe como cliente para probar el agente. Esta prueba no envía mensajes por WhatsApp."
                        : selected.historyRestricted
                          ? "Esta conversación está disponible para tomar. El historial se habilitará cuando la asignes a tu usuario."
                          : "No hay mensajes todavía."}
                    </p>
                  ) : null}
                  {selected.messages.map((item) => (
                    <div
                      key={
                        item.id ??
                        `${item.sessionId}-${item.createdAt}-${item.message}`
                      }
                      className={`message-row ${item.authorType}`}
                      data-provider-message-id={
                        item.providerMessageId || undefined
                      }
                    >
                      <div className="message-bubble">
                        {item.replyToMessage ? (
                          <button
                            type="button"
                            className="quoted-message"
                            onClick={() => {
                              const providerId =
                                item.replyToProviderMessageId;

                              if (!providerId) return;

                              const escaped =
                                typeof CSS !== "undefined" &&
                                typeof CSS.escape === "function"
                                  ? CSS.escape(providerId)
                                  : providerId.replace(
                                      /["\\]/g,
                                      "\\$&",
                                    );

                              const original =
                                document.querySelector(
                                  `[data-provider-message-id="${escaped}"]`,
                                );

                              original?.scrollIntoView({
                                behavior: "smooth",
                                block: "center",
                              });

                              if (original instanceof HTMLElement) {
                                original.classList.add(
                                  "message-highlight",
                                );

                                window.setTimeout(() => {
                                  original.classList.remove(
                                    "message-highlight",
                                  );
                                }, 1800);
                              }
                            }}
                          >
                            <strong>
                              {item.sourceName ||
                                (item.messageSource === "automation"
                                  ? "Mensaje automático"
                                  : "Respondiendo a")}
                            </strong>
                            <span>{item.replyToMessage}</span>
                          </button>
                        ) : null}

                        <span className="message-author">
                          {item.messageSource === "automation"
                            ? "Plantilla automática"
                            : item.authorType === "customer"
                              ? "Cliente"
                              : item.authorType === "advisor"
                                ? "Asesor"
                                : "IA"}
                        </span>
                        {item.messageType === "audio" && item.id ? (
                          <AudioMessagePlayer item={item} />
                        ) : item.messageType === "image" && item.id ? (
                          <>
                            <ImageMessageViewer item={item} />
                            {item.message &&
                            item.message !== "📷 Imagen recibida." ? (
                              <p>{item.message}</p>
                            ) : null}
                          </>
                        ) : (item.messageType === "video" ||
                            item.messageType === "document") &&
                          item.id ? (
                          <>
                            <FileMessageViewer item={item} />
                            {item.message &&
                            !/^🎥 Video (recibido|enviado)\.?$/i.test(
                              item.message,
                            ) &&
                            item.messageType === "video" ? (
                              <p>{item.message}</p>
                            ) : null}
                          </>
                        ) : item.messageType === "location" ? (
                          <LocationMessageViewer item={item} />
                        ) : (
                          <p>{item.message}</p>
                        )}
                        <time>{formatDate(item.createdAt)}</time>
                        {item.authorType !== "customer" && !isInternalTest && (
                          <div
                            role="status"
                            aria-label={
                              item.deliveryStatus === "read"
                                ? "Mensaje leído"
                                : item.deliveryStatus === "delivered"
                                  ? "Mensaje entregado"
                                  : item.deliveryStatus === "failed"
                                    ? "Mensaje no entregado"
                                    : item.deliveryStatus === "sent"
                                      ? "Enviado a Meta, entrega no confirmada"
                                      : "Estado de entrega sin confirmar"
                            }
                            title={item.providerError || undefined}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "flex-end",
                              gap: 5,
                              fontSize: 11,
                              marginTop: 4,
                              color:
                                item.deliveryStatus === "failed"
                                  ? "#b91c1c"
                                  : item.deliveryStatus === "read"
                                    ? "#2563eb"
                                    : "#64748b",
                            }}
                          >
                            <span aria-hidden="true">
                              {item.deliveryStatus === "failed" ? "⚠" :
                                item.deliveryStatus === "read" || item.deliveryStatus === "delivered"
                                  ? "✓✓" : item.deliveryStatus === "sent" ? "✓" : "◷"}
                            </span>
                            <span>
                              {item.deliveryStatus === "read" ? "Leído" :
                                item.deliveryStatus === "delivered" ? "Entregado" :
                                item.deliveryStatus === "failed" ? "No entregado" :
                                item.deliveryStatus === "sent" ? "Enviado · pendiente de entrega" :
                                "Entrega sin confirmar"}
                            </span>
                          </div>
                        )}
                        {item.authorType !== "customer" &&
                          item.deliveryStatus === "failed" &&
                          item.providerError && (
                            <p role="alert" style={{ fontSize: 11, color: "#b91c1c", marginTop: 4 }}>
                              {item.providerError.includes("131026")
                                ? "Este número podría no estar disponible en WhatsApp. Verifícalo; Meta no lo confirma con certeza."
                                : item.providerError.includes("131049")
                                  ? "Meta restringió esta entrega. Utiliza otra vía autorizada."
                                  : item.providerError.slice(0, 180)}
                            </p>
                          )}
                      </div>
                    </div>
                  ))}
                </div>

                {preparedTemplate?.sessionId === selected.session.id ? (
                  <div
                    style={{
                      margin: "0 16px 12px",
                      padding: 14,
                      border: "1px solid rgba(16, 185, 129, 0.35)",
                      borderRadius: 14,
                      background: "rgba(16, 185, 129, 0.08)",
                      display: "grid",
                      gap: 10,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        gap: 12,
                        alignItems: "flex-start",
                      }}
                    >
                      <div>
                        <strong>
                          Plantilla preparada: {preparedTemplate.name}
                        </strong>
                        <p
                          style={{
                            margin: "4px 0 0",
                            whiteSpace: "pre-wrap",
                            lineHeight: 1.45,
                          }}
                        >
                          {preparedTemplate.preview}
                        </p>
                        {preparedTemplate.usageLabels.length ? (
                          <small>
                            Uso: {preparedTemplate.usageLabels.join(" · ")}
                          </small>
                        ) : null}
                      </div>
                      <div
                        style={{
                          display: "flex",
                          gap: 8,
                          flexShrink: 0,
                        }}
                      >
                        <button
                          className="button primary"
                          type="button"
                          disabled={templateSending}
                          onClick={() => void sendPreparedWhatsappTemplate()}
                        >
                          {templateSending ? "Enviando…" : "Enviar plantilla"}
                        </button>
                        <button
                          className="button quiet"
                          type="button"
                          disabled={templateSending}
                          onClick={editPreparedWhatsappTemplate}
                        >
                          Editar
                        </button>
                        <button
                          className="button quiet"
                          type="button"
                          disabled={templateSending}
                          onClick={() => {
                            setPreparedTemplate(null);
                            setActionMessage("Plantilla preparada descartada.");
                          }}
                        >
                          Descartar
                        </button>
                      </div>
                    </div>
                    <small>
                      Al enviarla, ChatPro la registrará en el historial y
                      dejará la conversación tomada para continuar con texto o
                      audio como asesor.
                    </small>
                  </div>
                ) : null}

                {isInternalTest ? (
                  <form
                    className="reply-box"
                    onSubmit={sendInternalTestMessage}
                  >
                    <textarea
                      value={message}
                      onChange={(event) => {
                        const next = event.target.value;
                        const sessionId = selected?.session.id ?? "";

                        if (sessionId) {
                          conversationDraftsRef.current[sessionId] = next;
                        }

                        setMessage(next);
                        setQuickReplyOpen(false);
                      }}
                      placeholder="Escribe como cliente para probar el agente…"
                      rows={3}
                    />
                    <button
                      className="button primary"
                      type="submit"
                      disabled={internalTestLoading || !message.trim()}
                    >
                      {internalTestLoading ? "Probando…" : "Enviar al agente"}
                    </button>
                  </form>
                ) : selected.session.attentionStatus === "human" ? (
                  <form className="reply-box" onSubmit={sendMessage} onFocusCapture={engageAttentionVisit} onPointerDown={engageAttentionVisit}>
                    {recording || (audioBlob && audioPreviewUrl) ? (
                      <div
                        className={`wa-audio-composer ${
                          recording ? "recording" : "preview"
                        }`}
                      >
                        <button
                          type="button"
                          className="wa-audio-icon danger"
                          onClick={cancelAudioRecording}
                          disabled={audioSending}
                          aria-label="Eliminar grabación"
                          title="Eliminar grabación"
                        >
                          <span aria-hidden="true">⌫</span>
                        </button>

                        {recording ? (
                          <div className="wa-recording-progress">
                            <strong>
                              {formatRecordingTime(recordingSeconds)}
                            </strong>
                            <span className="wa-wave-line" aria-hidden="true">
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                              <i />
                            </span>
                          </div>
                        ) : (
                          <audio
                            controls
                            preload="metadata"
                            src={audioPreviewUrl}
                          />
                        )}

                        {recording ? (
                          <button
                            type="button"
                            className="wa-audio-icon stop"
                            onClick={stopAudioRecording}
                            aria-label="Detener grabación"
                            title="Detener grabación"
                          >
                            <span aria-hidden="true">■</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="wa-audio-icon send"
                            onClick={() => void sendAudioRecording()}
                            disabled={audioSending}
                            aria-label="Enviar audio"
                            title="Enviar audio"
                          >
                            <span aria-hidden="true">
                              {audioSending ? "…" : "➤"}
                            </span>
                          </button>
                        )}
                      </div>
                    ) : (
                      <>
                        {imageFiles.map((imageFile, index) => {
                          const imagePreviewUrl = imagePreviewUrls[index];

                          if (!imagePreviewUrl) return null;

                          return (
                            <div
                              className="wa-image-composer"
                              key={`${imageFile.name}-${imageFile.lastModified}-${index}`}
                            >
                              <button
                                type="button"
                                className="wa-image-remove"
                                onClick={() => removeImageDraft(index)}
                                disabled={imageSending}
                                aria-label={`Quitar imagen ${index + 1}`}
                                title="Quitar imagen"
                              >
                                ×
                              </button>
                              <img
                                src={imagePreviewUrl}
                                alt={`Vista previa de la imagen ${index + 1}`}
                              />
                              <div>
                                <strong>
                                  {imageFile.name || `Imagen ${index + 1}`}
                                </strong>
                                <small>
                                  {(imageFile.size / 1024 / 1024).toFixed(2)} MB
                                </small>
                              </div>
                            </div>
                          );
                        })}

                        <div className="reply-compose">
                          <div className="quick-reply-wrap">
                            <textarea
                              value={message}
                              onChange={(event) => {
                                const next = event.target.value;
                                const sessionId = selected?.session.id ?? "";

                                if (sessionId) {
                                  conversationDraftsRef.current[sessionId] = next;
                                }

                                setMessage(next);
                                setQuickReplyOpen(
                                  canUseQuickReplies &&
                                    next.trimStart().startsWith("/"),
                                );
                              }}
                              onFocus={() =>
                                setQuickReplyOpen(
                                  canUseQuickReplies &&
                                    message.trimStart().startsWith("/"),
                                )
                              }
                              onPaste={handleComposerPaste}
                              onKeyDown={(event) => {
                                if (
                                  event.key === "Enter" &&
                                  !event.shiftKey &&
                                  !event.nativeEvent.isComposing
                                ) {
                                  event.preventDefault();

                                  if (
                                    !actionLoading &&
                                    !imageSending &&
                                    !attachmentSending
                                  ) {
                                    if (imageFiles.length) {
                                      void sendSelectedImages();
                                    } else if (attachmentFile) {
                                      void sendSelectedAttachment();
                                    } else if (message.trim()) {
                                      void runAction("message");
                                    }
                                  }
                                }
                              }}
                              placeholder={
                                canUseQuickReplies
                                  ? "Escribe un mensaje o usa / para atajos…"
                                  : "Escribe un mensaje…"
                              }
                              rows={1}
                            />
                            {visibleQuickReplies.length ? (
                              <div className="quick-reply-menu">
                                {visibleQuickReplies.map((reply) => (
                                  <button
                                    key={reply.id}
                                    type="button"
                                    onMouseDown={(event) =>
                                      event.preventDefault()
                                    }
                                    onClick={() => chooseQuickReply(reply)}
                                  >
                                    <code>/{reply.shortcut}</code>
                                    <span>
                                      <b>{reply.title}</b>
                                      <small>{reply.category}</small>
                                    </span>
                                  </button>
                                ))}
                              </div>
                            ) : null}
                          </div>

                          {attachmentFile ? (
                            <div className="wa-attachment-draft">
                              <span aria-hidden="true">
                                {attachmentFile.type.startsWith("video/")
                                  ? "🎥"
                                  : attachmentFile.type.startsWith("audio/")
                                    ? "🎵"
                                    : "📄"}
                              </span>

                              <div>
                                <strong>{attachmentFile.name}</strong>
                                <small>
                                  {(attachmentFile.size / 1024 / 1024).toFixed(2)} MB
                                </small>
                              </div>

                              <button
                                type="button"
                                onClick={clearAttachmentDraft}
                                disabled={attachmentSending}
                                aria-label="Quitar archivo"
                                title="Quitar archivo"
                              >
                                ×
                              </button>
                            </div>
                          ) : null}

                          <input
                            ref={imageInputRef}
                            type="file"
                            multiple
                            accept="image/jpeg,image/png,image/webp,video/mp4,video/3gpp,audio/aac,audio/amr,audio/mpeg,audio/mp4,audio/ogg,audio/webm,audio/wav,application/pdf,text/plain,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                            hidden
                            onChange={(event) =>
                              selectMediaFiles(event.target.files)
                            }
                          />
                          {canSendMedia ? (
                            <button
                              type="button"
                              className="wa-idle-icon"
                              onClick={() => imageInputRef.current?.click()}
                              disabled={
                                actionLoading ||
                                audioSending ||
                                imageSending ||
                                attachmentSending ||
                                recording
                              }
                              aria-label="Adjuntar archivo"
                              title="Adjuntar archivo"
                            >
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M21.44 11.05 12 20.5a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                              </svg>
                            </button>
                          ) : null}

                          {canSendAudio ? (
                            <button
                              type="button"
                              className="wa-idle-icon"
                              onClick={() => void startAudioRecording()}
                              disabled={actionLoading || audioSending}
                              aria-label="Grabar audio"
                              title="Grabar audio"
                            >
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <rect
                                  x="9"
                                  y="2"
                                  width="6"
                                  height="12"
                                  rx="3"
                                />
                                <path d="M5 10a7 7 0 0 0 14 0" />
                                <path d="M12 17v5" />
                                <path d="M8 22h8" />
                              </svg>
                            </button>
                          ) : null}
                        </div>

                        <button
                          className="wa-text-send"
                          type="submit"
                          disabled={
                            actionLoading ||
                            imageSending ||
                            attachmentSending ||
                            (!message.trim() &&
                              imageFiles.length === 0 &&
                              !attachmentFile)
                          }
                          aria-label="Enviar mensaje"
                          title="Enviar mensaje"
                        >
                          <span aria-hidden="true">
                            {actionLoading || imageSending || attachmentSending ? "…" : "➤"}
                          </span>
                        </button>
                      </>
                    )}
                  </form>
                ) : (
                  <div className="reply-disabled">
                    {readOnlyAutomation
                      ? "Historial de notificaciones enviado por WhatsApp. Si el cliente responde, aparecerá una conversación normal que podrás atender."
                      : selected.session.attentionStatus === "closed"
                        ? "Esta conversación está finalizada. Si el cliente vuelve a escribir, la IA retomará automáticamente desde el historial."
                      : selected.session.attentionStatus === "waiting"
                        ? "Este chat está pendiente de asesor. Tómalo para responder como persona."
                        : selected.session.takeBlockedReason ||
                          "La IA está atendiendo. Cuando el chat quede inactivo podrá quedar disponible para seguimiento."}
                  </div>
                )}
              </>
            )}
          </section>

          <aside className="context-panel">
            <h2>Contexto del cliente</h2>
            {!selected ? (
              <p className="muted-copy">
                Selecciona un chat para ver el contexto comercial.
              </p>
            ) : (
              <>
                <dl className="context-list">
                  <div>
                    <dt>Canal</dt>
                    <dd>{customerChannelLabel(selected.session, selected.contact)}</dd>
                  </div>
                  <div>
                    <dt>Teléfono</dt>
                    <dd>{selected.session.customerPhone}</dd>
                  </div>
                  {selected.contact?.tags?.length ? (
                    <div>
                      <dt>Etiquetas</dt>
                      <dd className="contact-tag-summary">
                        {selected.contact.tags.map((tag) => (
                          <span
                            key={tag}
                            className={`contact-tag-chip contact-tag-color-${contactTagColor(tag)}`}
                          >
                            {tag}
                          </span>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Flujo actual</dt>
                    <dd>{selected.session.stage}</dd>
                  </div>
                  <div>
                    <dt>Estado</dt>
                    <dd>{statusLabel[selected.session.attentionStatus]}</dd>
                  </div>
                </dl>

                {!isInternalTest && canOpenStorefront ? (
                  <section className="storefront-card">
                    <div>
                      <h3>Tienda conectada</h3>
                      <p>
                        Abre la web pública de la empresa para copiar links y
                        enviarlos al cliente.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void openStorefront()}
                      disabled={storefrontLoading}
                    >
                      {storefrontLoading ? "Abriendo…" : "Abrir tienda ↗"}
                    </button>
                    {storefrontError ? <small>{storefrontError}</small> : null}
                  </section>
                ) : null}

                {!isInternalTest && canManageClients ? (
                  <form
                    className="contact-card-form"
                    onSubmit={saveContactFromInbox}
                  >
                    <div className="contact-card-heading">
                      <h3>Ficha comercial</h3>
                      <button type="submit" disabled={contactSaving}>
                        {contactSaving ? "Guardando…" : "Guardar"}
                      </button>
                    </div>

                    <label>
                      <span>Nombre visible</span>
                      <input
                        value={contactName}
                        onChange={(event) => setContactName(event.target.value)}
                        placeholder="Nombre del cliente"
                      />
                    </label>

                    <div className="contact-tag-field">
                      <span className="contact-tag-field-label">
                        Etiquetas
                      </span>

                      <div className="contact-tag-selected">
                        {contactTagNames(contactTags).length ? (
                          contactTagNames(contactTags).map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              className={`contact-tag-chip contact-tag-chip-removable contact-tag-color-${contactTagColor(tag)}`}
                              onClick={() => removeContactTag(tag)}
                              title={`Quitar ${tag}`}
                            >
                              <span>{tag}</span>
                              <strong aria-hidden="true">×</strong>
                            </button>
                          ))
                        ) : (
                          <span className="contact-tag-empty">
                            Sin etiquetas
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        className="contact-tag-add-button"
                        onClick={() =>
                          setTagPickerOpen((current) => !current)
                        }
                      >
                        {tagPickerOpen
                          ? "Cerrar etiquetas"
                          : "+ Etiqueta"}
                      </button>

                      {tagPickerOpen ? (
                        <div className="contact-tag-picker">
                          <div className="contact-tag-options">
                            {tagDefinitions
                              .filter((tag) => tag.isActive)
                              .map((tag) => {
                                const selectedTag =
                                  hasContactTag(tag.name);

                                const editing =
                                  editingTagId === tag.id;

                                if (editing) {
                                  return (
                                    <div
                                      key={tag.id}
                                      className="contact-tag-edit-card"
                                    >
                                      <input
                                        value={editingTagName}
                                        onChange={(event) =>
                                          setEditingTagName(event.target.value)
                                        }
                                        maxLength={60}
                                      />

                                      <div className="contact-tag-colors">
                                        {CONTACT_TAG_COLORS.map((color) => (
                                          <button
                                            key={color}
                                            type="button"
                                            className={`contact-tag-color-button contact-tag-dot-${color} ${
                                              editingTagColor === color
                                                ? "is-selected"
                                                : ""
                                            }`}
                                            onClick={() =>
                                              setEditingTagColor(color)
                                            }
                                            aria-label={`Color ${color}`}
                                          />
                                        ))}
                                      </div>

                                      <div className="contact-tag-edit-actions">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void updateContactTag()
                                          }
                                          disabled={
                                            !editingTagName.trim() ||
                                            tagSaving
                                          }
                                        >
                                          {tagSaving
                                            ? "Guardando…"
                                            : "Guardar cambios"}
                                        </button>

                                        <button
                                          type="button"
                                          onClick={cancelEditingTag}
                                          disabled={tagSaving}
                                        >
                                          Cancelar
                                        </button>
                                      </div>
                                    </div>
                                  );
                                }

                                return (
                                  <div
                                    key={tag.id}
                                    className="contact-tag-option-row"
                                  >
                                    <button
                                      type="button"
                                      className={`contact-tag-option ${
                                        selectedTag
                                          ? "is-selected"
                                          : ""
                                      }`}
                                      onClick={() =>
                                        toggleContactTag(tag.name)
                                      }
                                    >
                                      <span
                                        className={`contact-tag-dot contact-tag-dot-${tag.color}`}
                                      />
                                      <span>{tag.name}</span>
                                      <strong>
                                        {selectedTag ? "✓" : "+"}
                                      </strong>
                                    </button>

                                    {canManageTags ? (
                                      <div className="contact-tag-admin-actions">
                                        <button
                                          type="button"
                                          className="contact-tag-edit-button"
                                          onClick={() =>
                                            startEditingTag(tag)
                                          }
                                          title={`Editar ${tag.name}`}
                                          aria-label={`Editar ${tag.name}`}
                                        >
                                          ✎
                                        </button>

                                        <button
                                          type="button"
                                          className="contact-tag-delete-button"
                                          onClick={() =>
                                            void deleteContactTag(tag)
                                          }
                                          disabled={tagSaving}
                                          title={`Eliminar ${tag.name}`}
                                          aria-label={`Eliminar ${tag.name}`}
                                        >
                                          ×
                                        </button>
                                      </div>
                                    ) : null}
                                  </div>
                                );
                              })}

                            {!tagDefinitions.filter(
                              (tag) => tag.isActive,
                            ).length ? (
                              <p className="contact-tag-empty">
                                Todavía no hay etiquetas.
                              </p>
                            ) : null}
                          </div>

                          {canManageTags ? (
                          <div className="contact-tag-create">
                            <span>Nueva etiqueta</span>

                            <input
                              value={newTagName}
                              onChange={(event) =>
                                setNewTagName(event.target.value)
                              }
                              placeholder="Ej. Preventa"
                              maxLength={60}
                            />

                            <div className="contact-tag-colors">
                              {CONTACT_TAG_COLORS.map((color) => (
                                <button
                                  key={color}
                                  type="button"
                                  className={`contact-tag-color-button contact-tag-dot-${color} ${
                                    newTagColor === color
                                      ? "is-selected"
                                      : ""
                                  }`}
                                  onClick={() =>
                                    setNewTagColor(color)
                                  }
                                  aria-label={`Color ${color}`}
                                  title={color}
                                />
                              ))}
                            </div>

                            <button
                              type="button"
                              className="contact-tag-create-button"
                              onClick={() =>
                                void createContactTag()
                              }
                              disabled={
                                !newTagName.trim() ||
                                tagSaving
                              }
                            >
                              {tagSaving
                                ? "Creando…"
                                : "Crear etiqueta"}
                            </button>
                          </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>

                    <label>
                      <span>Notas internas</span>
                      <textarea
                        value={contactNotes}
                        onChange={(event) =>
                          setContactNotes(event.target.value)
                        }
                        placeholder="Datos útiles para vender y atender mejor. No lo ve el cliente."
                        rows={4}
                      />
                    </label>

                    <p className="contact-card-helper">
                      Selecciona o crea etiquetas para organizar la conversación.
                      Las notas son solo para el equipo.
                    </p>
                  </form>
                ) : null}

                {typeof (selected.session.context as Record<string, unknown>)
                  .handoff === "object" ? (
                  <section className="contact-notes-context">
                    <h3>Transferencia a asesor</h3>
                    <p>
                      {compactTransferText(
                        (selected.session.context as Record<string, any>)
                          .handoff?.summary,
                        "Revisa el último mensaje del cliente y continúa la atención.",
                        280,
                      )}
                    </p>
                    <small>
                      <strong>Motivo:</strong>{" "}
                      {compactTransferText(
                        (selected.session.context as Record<string, any>)
                          .handoff?.reason,
                        "Requiere atención de un asesor.",
                        160,
                      )}
                    </small>
                  </section>
                ) : null}

                <section className="cart-context">
                  <div className="cart-context-heading">
                    <h3>Carrito actual</h3>
                    <strong>
                      {cartLines.length ? formatMoney(cartTotal) : "Vacío"}
                    </strong>
                  </div>
                  {cartLines.length ? (
                    <ul>
                      {cartLines.map((line, index) => (
                        <li key={`${String(line.variantId ?? index)}-${index}`}>
                          <span>{String(line.productTitle ?? "Producto")}</span>
                          <small>
                            {String(line.variantTitle ?? "")}
                            {line.quantity
                              ? ` · ${String(line.quantity)} und.`
                              : ""}
                          </small>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted-copy">
                      No hay productos guardados en el carrito de esta
                      conversación.
                    </p>
                  )}
                </section>
              </>
            )}
          </aside>
        </div>
      </section>
    </main>
  );
}
