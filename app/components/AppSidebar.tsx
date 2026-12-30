'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import styles from './AppSidebar.module.css';

type AppSidebarProps = {
  companyName?: string;
  hideMobileNavigation?: boolean;
  beforeNavigate?: (href: string) => Promise<boolean>;
};

type CompanyOption = {
  id: string;
  slug: string;
  name: string;
  roleKey: string;
  roleName: string;
};

type Session = {
  companySlug?: string;
  companyName?: string;
  roleKey?: string;
  userId?: string | null;
};

type Capabilities = {
  inbox: boolean;
  clients: boolean;
  automations: boolean;
  statistics: boolean;
  configuration: boolean;
  testAgent: boolean;
  health: boolean;
};

const baseNavigation: Array<{
  href: string;
  label: string;
  icon: string;
  exact?: boolean;
  capability: keyof Capabilities;
}> = [
  {
    href: '/',
    label: 'Bandeja',
    icon: '▣',
    exact: true,
    capability: 'inbox',
  },
  {
    href: '/clientes',
    label: 'Clientes',
    icon: '♙',
    capability: 'clients',
  },
  {
    href: '/leads',
    label: 'Leads',
    icon: '◎',
    capability: 'clients',
  },
  {
    href: '/ia',
    label: 'IA',
    icon: '✦',
    capability: 'configuration',
  },
  {
    href: '/automatizaciones',
    label: 'Automatizaciones',
    icon: '⚡',
    capability: 'automations',
  },
  {
    href: '/estadisticas',
    label: 'Estadísticas',
    icon: '▥',
    capability: 'statistics',
  },
];

function isActive(pathname: string, href: string, exact?: boolean): boolean {
  if (exact) return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppSidebar({
  companyName = 'Empresa',
  hideMobileNavigation = false,
  beforeNavigate,
}: AppSidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  function guardNavigation(href: string, event: { preventDefault: () => void }) {
    if (!beforeNavigate) return;
    event.preventDefault();
    void beforeNavigate(href).then(allowed => { if (allowed) router.push(href); });
  }
  const [roleKey, setRoleKey] = useState('');
  const [unifiedPanelEnabled, setUnifiedPanelEnabled] = useState(false);
  const [panelOptedIn, setPanelOptedIn] = useState(false);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [activeCompany, setActiveCompany] = useState(companyName);
  const [activeSlug, setActiveSlug] = useState('');
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [changingCompany, setChangingCompany] = useState(false);
  const [mobileCompanyOpen, setMobileCompanyOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let alive = true;

    async function load() {
      try {
        const sessionResponse = await fetch('/api/auth/session', {
          cache: 'no-store',
        });
        const sessionData = (await sessionResponse.json()) as {
          session?: Session;
          unifiedPanelEnabled?: boolean;
        };

        if (!alive || !sessionResponse.ok || !sessionData.session) return;

        const session = sessionData.session;
        const optedIn = sessionData.unifiedPanelEnabled === true;
        setPanelOptedIn(optedIn);
        const normalizedRoleKey =
          session.roleKey?.trim().toLowerCase() || '';

        setRoleKey(normalizedRoleKey);
        setActiveCompany(session.companyName?.trim() || companyName);
        setActiveSlug(session.companySlug?.trim().toLowerCase() || '');

        try {
          const capabilitiesResponse = await fetch(
            '/api/auth/capabilities',
            { cache: 'no-store' },
          );
          const capabilitiesData = (await capabilitiesResponse.json()) as {
            ok?: boolean;
            capabilities?: Capabilities;
            unifiedPanelEnabled?: boolean;
          };

          if (!alive) return;
          if (capabilitiesResponse.ok && capabilitiesData.ok &&
              capabilitiesData.capabilities) {
            setCapabilities(capabilitiesData.capabilities);
            setUnifiedPanelEnabled(capabilitiesData.unifiedPanelEnabled === true);
          } else if (optedIn) {
            // For new-panel tenants, never show guessed permissions when API fails.
            setCapabilities({
              inbox: false, clients: false, automations: false,
              statistics: false, configuration: false, testAgent: false,
              health: false,
            });
            setUnifiedPanelEnabled(false);
          }
        } catch {
          const fullAccess =
            normalizedRoleKey === 'owner' ||
            normalizedRoleKey === 'admin';

          if (alive) {
            setCapabilities({
              inbox: !optedIn,
              clients: !optedIn,
              automations: !optedIn && fullAccess,
              statistics: !optedIn && fullAccess,
              configuration: !optedIn && fullAccess,
              testAgent: !optedIn && fullAccess,
              health: !optedIn && fullAccess,
            });
            if (optedIn) setUnifiedPanelEnabled(false);
          }
        }

        if (!session.userId) return;

        const companiesResponse = await fetch('/api/auth/companies', {
          cache: 'no-store',
        });
        const companiesData = (await companiesResponse.json()) as {
          ok?: boolean;
          companies?: CompanyOption[];
        };

        if (alive && companiesResponse.ok && companiesData.ok) {
          setCompanies(companiesData.companies || []);
        }
      } catch {
        // La navegación sigue funcionando aunque no se cargue el selector.
      }
    }

    void load();

    return () => {
      alive = false;
    };
  }, [companyName]);

  useEffect(() => {
    setMobileCompanyOpen(false);
  }, [pathname, hideMobileNavigation]);

  const fullAccess = roleKey === 'owner' || roleKey === 'admin';
  const effectiveCapabilities: Capabilities = capabilities ?? {
    inbox: !panelOptedIn,
    clients: !panelOptedIn,
    automations: !panelOptedIn && fullAccess,
    statistics: !panelOptedIn && fullAccess,
    configuration: !panelOptedIn && fullAccess,
    testAgent: !panelOptedIn && fullAccess,
    health: !panelOptedIn && fullAccess,
  };

  const isServiceTenant = activeSlug === 'emprende-con-maogo';

  const navigation: Array<{
    href: string;
    label: string;
    icon: string;
    exact?: boolean;
  }> = [
    ...(unifiedPanelEnabled ? [{ href: '/panel', label: 'Centro de operaciones', icon: '◫', exact: true }] : []),
    ...baseNavigation.filter(
      (item) =>
        effectiveCapabilities[item.capability] &&
        (item.href !== '/leads' || isServiceTenant),
    ),
    ...(effectiveCapabilities.configuration
      ? [
          {
            href: '/configuracion',
            label: 'Configuración',
            icon: '⚙',
          },
        ]
      : []),
  ];

  async function changeCompany(companySlug: string) {
    if (!companySlug || companySlug === activeSlug || changingCompany) {
      if (companySlug === activeSlug) setMobileCompanyOpen(false);
      return;
    }

    setMessage('');
    setChangingCompany(true);

    try {
      const response = await fetch('/api/auth/switch-company', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ companySlug }),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        error?: string;
        unifiedPanelEnabled?: boolean;
      };

      if (!response.ok || !data.ok) {
        setMessage(data.error || 'No se pudo cambiar de empresa.');
        return;
      }

      window.location.assign(data.unifiedPanelEnabled ? '/panel' : '/');
    } catch {
      setMessage('No se pudo cambiar de empresa.');
    } finally {
      setChangingCompany(false);
    }
  }

  async function logout() {
    setLoggingOut(true);
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.assign('/login');
    }
  }

  const canSwitch = companies.length > 1;

  return (
    <>
      <aside className={styles.sidebar}>
        <div className={styles.brand}>
          <img src="/media/logo-chatpro-azul-amarillo.png" className={styles.brandLogo} alt="MW1" />
        </div>

        <nav className={styles.nav} aria-label="Navegación principal">
          {navigation.map((item) => {
            const active = isActive(pathname, item.href, item.exact);

            return (
              <Link
                className={`${styles.item} ${active ? styles.active : ''}`}
                href={item.href}
                onNavigate={event => guardNavigation(item.href, event)}
                key={item.href}
              >
                <span>{item.icon}</span>
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className={styles.footer}>
          <span className={styles.footerAvatar}>
            {activeCompany.trim().slice(0, 1).toUpperCase() || 'E'}
          </span>
          <span className={styles.companyBlock}>
            <strong>{activeCompany}</strong>
            <small>{canSwitch ? 'Empresa activa' : 'Empresa'}</small>
          </span>
        </div>

        {canSwitch ? (
          <label className={styles.companyPicker}>
            <span>Cambiar empresa</span>
            <select
              value={activeSlug}
              onChange={(event) => void changeCompany(event.target.value)}
              disabled={changingCompany}
            >
              {companies.map((company) => (
                <option key={company.id} value={company.slug}>
                  {company.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {message ? <p className={styles.companyError}>{message}</p> : null}

        <button
          type="button"
          onClick={() => void logout()}
          disabled={loggingOut}
          className={styles.logout}
        >
          {loggingOut ? 'Cerrando sesión…' : 'Cerrar sesión'}
        </button>
      </aside>

      <nav
        className={`${styles.mobileNav} ${
          hideMobileNavigation ? styles.mobileNavHidden : ''
        }`}
        aria-label="Navegación móvil"
        aria-hidden={hideMobileNavigation}
      >
        {effectiveCapabilities.inbox ? (
          <Link
            className={`${styles.mobileNavItem} ${
              isActive(pathname, '/', true) ? styles.mobileNavActive : ''
            }`}
            href="/"
            onNavigate={event => guardNavigation('/', event)}
          >
            <span aria-hidden="true">◉</span>
            <small>Bandeja</small>
          </Link>
        ) : null}

        {effectiveCapabilities.clients ? (
          <Link
            className={`${styles.mobileNavItem} ${
              isActive(pathname, '/clientes') ? styles.mobileNavActive : ''
            }`}
            href="/clientes"
            onNavigate={event => guardNavigation('/clientes', event)}
          >
            <span aria-hidden="true">◎</span>
            <small>Clientes</small>
          </Link>
        ) : null}

        {effectiveCapabilities.clients && isServiceTenant ? (
          <Link
            className={`${styles.mobileNavItem} ${
              isActive(pathname, '/leads') ? styles.mobileNavActive : ''
            }`}
            href="/leads"
            onNavigate={event => guardNavigation('/leads', event)}
          >
            <span aria-hidden="true">◌</span>
            <small>Leads</small>
          </Link>
        ) : null}

        {effectiveCapabilities.statistics ? (
          <Link
            className={`${styles.mobileNavItem} ${
              isActive(pathname, '/estadisticas') ? styles.mobileNavActive : ''
            }`}
            href="/estadisticas"
            onNavigate={event => guardNavigation('/estadisticas', event)}
          >
            <span aria-hidden="true">▥</span>
            <small>Estadísticas</small>
          </Link>
        ) : null}

        {canSwitch ? (
          <button
            type="button"
            className={`${styles.mobileNavItem} ${
              mobileCompanyOpen ? styles.mobileNavActive : ''
            }`}
            onClick={() => setMobileCompanyOpen((current) => !current)}
            disabled={changingCompany}
            aria-expanded={mobileCompanyOpen}
            aria-haspopup="dialog"
          >
            <span aria-hidden="true">⇄</span>
            <small>Empresa</small>
          </button>
        ) : null}

        <button
          type="button"
          className={styles.mobileNavItem}
          onClick={() => void logout()}
          disabled={loggingOut}
        >
          <span aria-hidden="true">↪</span>
          <small>{loggingOut ? 'Saliendo…' : 'Salir'}</small>
        </button>
      </nav>

      {mobileCompanyOpen && canSwitch && !hideMobileNavigation ? (
        <>
          <button
            type="button"
            className={styles.mobileCompanyBackdrop}
            aria-label="Cerrar selector de empresa"
            onClick={() => setMobileCompanyOpen(false)}
          />
          <section
            className={styles.mobileCompanySheet}
            role="dialog"
            aria-modal="true"
            aria-label="Cambiar empresa"
          >
            <header className={styles.mobileCompanyHeader}>
              <div>
                <small>Empresa activa</small>
                <strong>{activeCompany}</strong>
              </div>
              <button
                type="button"
                onClick={() => setMobileCompanyOpen(false)}
                aria-label="Cerrar"
              >
                ×
              </button>
            </header>

            <div className={styles.mobileCompanyList}>
              {companies.map((company) => {
                const active = company.slug === activeSlug;
                return (
                  <button
                    key={company.id}
                    type="button"
                    className={active ? styles.mobileCompanyActive : ''}
                    onClick={() => void changeCompany(company.slug)}
                    disabled={changingCompany}
                  >
                    <span className={styles.mobileCompanyAvatar}>
                      {company.name.trim().slice(0, 1).toUpperCase() || 'E'}
                    </span>
                    <span className={styles.mobileCompanyCopy}>
                      <strong>{company.name}</strong>
                      <small>{active ? 'Empresa activa' : company.roleName}</small>
                    </span>
                    <span className={styles.mobileCompanyCheck} aria-hidden="true">
                      {active ? '✓' : '›'}
                    </span>
                  </button>
                );
              })}
            </div>

            {message ? <p className={styles.mobileCompanyError}>{message}</p> : null}
          </section>
        </>
      ) : null}
    </>
  );
}
