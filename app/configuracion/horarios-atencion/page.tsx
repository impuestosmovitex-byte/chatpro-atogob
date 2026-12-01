'use client';

import {
  FormEvent,
  useEffect,
  useState,
} from 'react';
import { AppSidebar } from '../../components/AppSidebar';
import styles from './page.module.css';

type Day = {
  dayOfWeek: number;
  label: string;
  isOpen: boolean;
  startTime: string;
  endTime: string;
};

type Advisor = {
  userId: string;
  fullName: string;
  status: 'available' | 'busy' | 'away' | 'offline';
  hasAssignedArea: boolean;
};

type Configuration = {
  timezone: string;
  humanAttentionEnabled: boolean;
  autoReturnToAiHours: number;
  outsideHoursMessage: string;
  handoffMessages: {
    assigned: string;
    busy: string;
    noArea: string;
  };
  advisors: Advisor[];
  availabilityError: string;
  advisorsCanTakeAi: boolean;
  aiTakeAfterMinutes: number;
  aiAutoArchiveEnabled: boolean;
  aiAutoArchiveHours: number;
  hours: Day[];
};

export default function Page() {
  const [configuration, setConfiguration] =
    useState<Configuration | null>(null);
  const [companyName, setCompanyName] =
    useState('Empresa');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch('/api/support-settings', {
      cache: 'no-store',
    })
      .then((response) => response.json())
      .then((data) => {
        if (!data.ok) {
          throw new Error(data.error);
        }

        setConfiguration({
          ...data.configuration,
          timezone: data.configuration.timezone || 'UTC',
          advisors: data.configuration.advisors ?? [],
          availabilityError: data.configuration.availabilityError ?? '',
          handoffMessages: data.configuration.handoffMessages ?? {
            assigned: '¡Claro! Ya te transfiero con {asesor}.',
            busy: 'Estamos buscando un asesor disponible.',
            noArea: 'Tu solicitud quedó pendiente para nuestro equipo.',
          },
        });
        setCompanyName(data.company?.name || 'Empresa');
      })
      .catch((error) =>
        setMessage(
          error instanceof Error
            ? error.message
            : 'No se pudo cargar.',
        ),
      );
  }, []);

  async function refreshAvailability() {
    try {
      const response = await fetch('/api/support-settings', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || !data.ok) {
        throw new Error(data.error || 'No se pudo actualizar la disponibilidad.');
      }
      setConfiguration((current) => current ? {
        ...current,
        advisors: data.configuration.advisors ?? [],
        availabilityError: data.configuration.availabilityError ?? '',
      } : current);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'No se pudo actualizar.');
    }
  }

  function updateDay(
    dayOfWeek: number,
    changes: Partial<Day>,
  ) {
    setConfiguration((current) =>
      current
        ? {
            ...current,
            hours: current.hours.map((day) =>
              day.dayOfWeek === dayOfWeek
                ? { ...day, ...changes }
                : day,
            ),
          }
        : current,
    );
  }

  async function save(
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();

    if (!configuration) return;

    setSaving(true);
    setMessage('');

    try {
      const response = await fetch(
        '/api/support-settings',
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
          },
          body: JSON.stringify(configuration),
        },
      );
      const data = await response.json();

      if (!response.ok || !data.ok) {
        throw new Error(
          data.error || 'No se pudo guardar.',
        );
      }

      setMessage(data.message || 'Guardado.');
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : 'Error',
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className={styles.shell}>
      <AppSidebar companyName={companyName} />

      <section className={styles.workspace}>
        <header>
          <div>
            <p>CONFIGURACIÓN</p>
            <h1>
              Horarios y atención · {companyName}
            </h1>
            <span>
              La IA atiende 24/7. Aquí controlas la
              atención de asesores y cuándo pueden
              tomar chats inactivos.
            </span>
          </div>

          <button
            type="button"
            onClick={() =>
              location.assign('/configuracion')
            }
          >
            ← Volver
          </button>
        </header>

        {!configuration ? (
          <div>
            <p>Cargando…</p>
            {message ? (
              <p className={styles.msg}>{message}</p>
            ) : null}
          </div>
        ) : (
          <form onSubmit={save}>
            <article>
              <div className={styles.head}>
                <div>
                  <h2>Atención humana</h2>
                  <small>
                    Fuera de horario, los casos que
                    requieren persona quedarán pendientes.
                  </small>
                </div>

                <label>
                  <input
                    type="checkbox"
                    checked={
                      configuration.humanAttentionEnabled
                    }
                    onChange={(event) =>
                      setConfiguration({
                        ...configuration,
                        humanAttentionEnabled:
                          event.target.checked,
                      })
                    }
                  />{' '}
                  {configuration.humanAttentionEnabled
                    ? 'Activa'
                    : 'Pausada'}
                </label>
              </div>

              <label>
                Devolver automáticamente a IA después de
                <input
                  type="number"
                  min="1"
                  max="168"
                  value={
                    configuration.autoReturnToAiHours
                  }
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      autoReturnToAiHours:
                        Number(event.target.value) || 1,
                    })
                  }
                />
                horas sin actividad del asesor
              </label>

              <small>
                El horario real determina si se puede transferir; los mensajes
                que ve el cliente se personalizan más abajo.
              </small>
            </article>

            <article>
              <div className={styles.head}>
                <div>
                  <h2>Chats inactivos de la IA</h2>
                  <small>
                    Permite seguimiento humano sin
                    interrumpir conversaciones activas.
                  </small>
                </div>

                <label>
                  <input
                    type="checkbox"
                    checked={
                      configuration.advisorsCanTakeAi
                    }
                    onChange={(event) =>
                      setConfiguration({
                        ...configuration,
                        advisorsCanTakeAi:
                          event.target.checked,
                      })
                    }
                  />{' '}
                  {configuration.advisorsCanTakeAi
                    ? 'Permitido'
                    : 'Bloqueado'}
                </label>
              </div>

              <label>
                Una conversación de IA queda disponible
                después de
                <input
                  type="number"
                  min="1"
                  max="10080"
                  value={
                    configuration.aiTakeAfterMinutes
                  }
                  disabled={
                    !configuration.advisorsCanTakeAi
                  }
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      aiTakeAfterMinutes:
                        Number(event.target.value) || 1,
                    })
                  }
                />
                minutos sin actividad
              </label>

              <small>
                Propietarios y administradores pueden
                intervenir inmediatamente. Los asesores
                solo podrán tomar chats cuando cumplan
                este tiempo.
              </small>
            </article>

            <article>
              <h2>Horarios de asesores</h2>
              <p className={styles.note}>
                Selecciona los días y horas reales de atención. Los días
                desmarcados están cerrados. Fuera de estas franjas, los chats
                se conservarán pendientes y se mostrará el mensaje de ausencia.
              </p>
              <label>
                Zona horaria de la empresa (IANA)
                <input
                  type="text"
                  value={configuration.timezone}
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      timezone: event.target.value,
                    })
                  }
                  placeholder="America/Bogota"
                />
                <small>Ejemplos: America/Bogota, America/Mexico_City o Europe/Madrid.</small>
              </label>

              {configuration.hours.map((day) => (
                <div
                  className={styles.day}
                  key={day.dayOfWeek}
                >
                  <label>
                    <input
                      type="checkbox"
                      checked={day.isOpen}
                      onChange={(event) =>
                        updateDay(day.dayOfWeek, {
                          isOpen: event.target.checked,
                        })
                      }
                    />{' '}
                    <b>{day.label}</b>
                  </label>

                  {day.isOpen ? (
                    <span>
                      <input
                        type="time"
                        value={day.startTime}
                        onChange={(event) =>
                          updateDay(day.dayOfWeek, {
                            startTime:
                              event.target.value,
                          })
                        }
                      />{' '}
                      a{' '}
                      <input
                        type="time"
                        value={day.endTime}
                        onChange={(event) =>
                          updateDay(day.dayOfWeek, {
                            endTime:
                              event.target.value,
                          })
                        }
                      />
                    </span>
                  ) : (
                    <em>Cerrado</em>
                  )}
                </div>
              ))}
            </article>

            <article>
              <div className={styles.head}>
                <div>
                  <h2>Disponibilidad actual de asesores</h2>
                  <small>
                    La disponibilidad depende del estado conectado del asesor,
                    de su actividad reciente y de las áreas que tenga asignadas.
                    Estar dentro del horario no implica que haya alguien disponible.
                  </small>
                </div>
                <button type="button" onClick={() => void refreshAvailability()}>
                  Actualizar estados
                </button>
              </div>
              {configuration.availabilityError ? (
                <p className={styles.msg}>{configuration.availabilityError}</p>
              ) : configuration.advisors.length ? (
                <div className={styles.advisorList}>
                  {configuration.advisors.map((advisor) => (
                    <div className={styles.advisor} key={advisor.userId}>
                      <span>{advisor.fullName}</span>
                      <strong>
                        {advisor.status === 'available' ? 'Disponible'
                          : advisor.status === 'busy' ? 'Ocupado'
                          : advisor.status === 'away' ? 'Ausente'
                          : 'Desconectado'}
                        {!advisor.hasAssignedArea ? ' · Sin área asignada' : ''}
                      </strong>
                    </div>
                  ))}
                </div>
              ) : (
                <p className={styles.note}>No hay asesores activos configurados.</p>
              )}
              <p className={styles.note}>
                Cada asesor cambia su estado en la bandeja. Para asignar
                usuarios y áreas de atención, utiliza la administración del equipo.
              </p>
              <div className={styles.links}>
                <a href="/usuarios">Administrar asesores</a>
                <a href="/configuracion/areas-atencion">Administrar áreas</a>
                <a href="/">Abrir bandeja</a>
              </div>
            </article>

            <article>
              <h2>Mensajes al transferir a un asesor</h2>
              <p className={styles.note}>
                Personaliza lo que recibirá el cliente en cada situación. Estos
                mensajes se guardan solo para {companyName}. Puedes usar
                {' {horario} '} para insertar automáticamente los horarios
                configurados y {' {asesor} '} para el nombre del asesor asignado.
                Si no incluyes la variable, MW1 no añadirá esos datos.
              </p>

              <label>
                Fuera del horario de atención
                <textarea
                  rows={3}
                  maxLength={700}
                  value={configuration.outsideHoursMessage}
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      outsideHoursMessage: event.target.value,
                    })
                  }
                />
                <small>
                  Se utiliza cuando los asesores están fuera de las franjas
                  horarias configuradas.
                </small>
              </label>

              <label>
                En horario, pero sin asesores disponibles
                <textarea
                  rows={3}
                  maxLength={700}
                  value={configuration.handoffMessages.busy}
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      handoffMessages: {
                        ...configuration.handoffMessages,
                        busy: event.target.value,
                      },
                    })
                  }
                />
                <small>
                  La solicitud queda pendiente sin prometer una transferencia
                  que todavía no se realizó.
                </small>
              </label>

              <label>
                Transferencia realizada correctamente
                <textarea
                  rows={3}
                  maxLength={700}
                  value={configuration.handoffMessages.assigned}
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      handoffMessages: {
                        ...configuration.handoffMessages,
                        assigned: event.target.value,
                      },
                    })
                  }
                />
                <small>
                  Solo se utiliza cuando la plataforma confirmó la asignación
                  real a un asesor.
                </small>
              </label>

              <label>
                Cuando no hay un área de atención configurada
                <textarea
                  rows={3}
                  maxLength={700}
                  value={configuration.handoffMessages.noArea}
                  onChange={(event) =>
                    setConfiguration({
                      ...configuration,
                      handoffMessages: {
                        ...configuration.handoffMessages,
                        noArea: event.target.value,
                      },
                    })
                  }
                />
              </label>
            </article>

            {message ? (
              <p className={styles.msg}>{message}</p>
            ) : null}

            <button
              className={styles.save}
              disabled={saving}
            >
              {saving
                ? 'Guardando…'
                : 'Guardar horarios y atención'}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
