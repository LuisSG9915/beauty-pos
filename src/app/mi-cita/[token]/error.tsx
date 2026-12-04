"use client";

import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import { reportarErrorCliente } from "@/lib/observability/reportar-error";

/**
 * Error boundary de "mi cita" (enlace de autogestión). Solo ofrece reintentar:
 * el token del enlace nunca se muestra en pantalla.
 */
export default function MiCitaError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    reportarErrorCliente({ error, digest: error.digest });
  }, [error]);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6 text-foreground">
      <div
        className="w-full max-w-md rounded-2xl border border-border bg-card px-6 py-10 text-center shadow-sm"
        role="alert"
      >
        <h1 className="text-xl font-semibold">No pudimos mostrar tu cita</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Puede ser la conexión o un problema momentáneo. Intenta de nuevo; tu cita no cambió. Si sigue pasando, llama
          al salón.
        </p>
        {error.digest ? (
          <p className="mt-2 text-op-xs text-muted-foreground">Referencia: {error.digest}</p>
        ) : null}
        <div className="mt-6 flex justify-center">
          <Button
            className="min-h-11 rounded-xl"
            data-action-clave="1"
            data-action-id="mi_cita.error.reintentar"
            onClick={() => retry()}
            type="button"
          >
            Intentar de nuevo
          </Button>
        </div>
      </div>
    </main>
  );
}
