"use client";

import Script from "next/script";
import { useEffect, useRef, useState } from "react";

type TurnstileApi = {
  render: (contenedor: HTMLElement, opciones: Record<string, unknown>) => string | undefined;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

type TurnstileWidgetProps = {
  className?: string;
  theme?: "light" | "dark" | "auto";
  size?: "normal" | "compact" | "flexible";
  /**
   * Contador de reinicio: cada vez que cambia (y es > 0) se pide un token
   * nuevo. Úsalo tras un envío fallido, porque el token ya se gastó.
   */
  reinicio?: number;
};

function turnstileApi(): TurnstileApi | undefined {
  return (window as Window & { turnstile?: TurnstileApi }).turnstile;
}

/**
 * Widget de Cloudflare Turnstile en render explícito: se dibuja en cada
 * montaje (el render implícito solo escanea el DOM al cargar el script, así
 * que un formulario que se desmonta y vuelve a montar quedaba sin widget).
 * Si NEXT_PUBLIC_TURNSTILE_SITE_KEY no está definida (en local/tests),
 * no renderiza nada para no bloquear al usuario ni a los tests E2E.
 */
export function TurnstileWidget({ className, theme = "auto", size = "normal", reinicio = 0 }: TurnstileWidgetProps) {
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const contenedor = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const [scriptListo, setScriptListo] = useState(false);

  useEffect(() => {
    const api = turnstileApi();
    if (!siteKey || !scriptListo || !contenedor.current || !api) return;
    let id: string | undefined;
    try {
      id = api.render(contenedor.current, { sitekey: siteKey, theme, size });
    } catch {
      return;
    }
    widgetId.current = id ?? null;
    return () => {
      widgetId.current = null;
      if (!id) return;
      try {
        api.remove(id);
      } catch {
        // El widget ya no existe; nada que limpiar.
      }
    };
  }, [siteKey, scriptListo, theme, size]);

  useEffect(() => {
    if (!reinicio || !widgetId.current) return;
    try {
      turnstileApi()?.reset(widgetId.current);
    } catch {
      // Si no se puede reiniciar, el servidor pedirá verificar de nuevo.
    }
  }, [reinicio]);

  if (!siteKey) {
    return null;
  }

  return (
    <div className={className ?? "my-2"}>
      <Script
        onReady={() => setScriptListo(true)}
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        strategy="afterInteractive"
      />
      <div ref={contenedor} />
    </div>
  );
}
