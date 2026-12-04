"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import { reportarErrorCliente } from "@/lib/observability/reportar-error";

/**
 * Error boundary de la reserva pública. Sin él, cualquier fallo caía en el
 * `global-error` y la clienta veía una pantalla genérica sin salida. Aquí se
 * le ofrece reintentar o empezar de nuevo, sin detalles técnicos.
 */
export default function ReservarError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params?.slug === "string" ? params.slug : null;

  useEffect(() => {
    reportarErrorCliente({ error, digest: error.digest });
  }, [error]);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6 text-foreground">
      <div
        className="w-full max-w-md rounded-2xl border border-border bg-card px-6 py-10 text-center shadow-sm"
        role="alert"
      >
        <h1 className="text-xl font-semibold">No pudimos mostrar la reserva</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          Puede ser la conexión o un problema momentáneo. Intenta de nuevo; si sigue pasando, llama al salón para
          agendar tu cita.
        </p>
        {error.digest ? (
          <p className="mt-2 text-op-xs text-muted-foreground">Referencia: {error.digest}</p>
        ) : null}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <Button
            className="min-h-11 rounded-xl"
            data-action-clave="1"
            data-action-id="reserva.error.reintentar"
            onClick={() => retry()}
            type="button"
          >
            Intentar de nuevo
          </Button>
          {slug ? (
            <Link
              className="inline-flex min-h-11 items-center rounded-xl border border-border bg-card px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-primary"
              data-action-id="reserva.error.empezar"
              href={`/reservar/${encodeURIComponent(slug)}`}
            >
              Empezar de nuevo
            </Link>
          ) : null}
        </div>
      </div>
    </main>
  );
}
