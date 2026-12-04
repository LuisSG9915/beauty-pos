"use server";

import { redirect } from "next/navigation";
import { z } from "zod";

import { buildAdminHref } from "@/lib/url-context";
import { requireAuthenticatedUser } from "@/lib/auth/access";
import { hasPermission, resolveAccessSafe } from "@/lib/auth/authorization";
import { guardarConfiguracionesPos } from "@/modules/pos/queries";

const schema = z.object({
  organizacionId: z.string().uuid(),
  valores: z.record(z.string(), z.boolean()),
});

/**
 * Guarda la selección de características del POS para una organización.
 * Solo el miembro activo de la organización puede modificarla.
 * Navega (redirect) al POS tras guardar, o de vuelta a la selección con un
 * aviso de error cuando algo falla.
 */
export async function guardarSeleccionCaracteristicasPos(
  formData: FormData,
): Promise<void> {
  let valores: Record<string, boolean>;
  try {
    valores = JSON.parse(String(formData.get("valores") ?? "{}"));
  } catch {
    redirect(
      buildAdminHref("/pos/inicio", {
        organizationId: String(formData.get("organizacionId")),
        extra: { error: "seleccion-invalida" },
      }),
    );
    return;
  }

  const parsed = schema.safeParse({
    organizacionId: formData.get("organizacionId"),
    valores,
  });
  if (!parsed.success) {
    redirect(
      buildAdminHref("/pos/inicio", {
        organizationId: String(formData.get("organizacionId")),
        extra: { error: "seleccion-invalida" },
      }),
    );
    return;
  }

  const { organizacionId } = parsed.data;

  const { user } = await requireAuthenticatedUser();

  // Membresía activa + permiso (no basta con que exista la fila).
  const access = await resolveAccessSafe(organizacionId, user);
  const membresia = access && hasPermission(access, "organizaciones.editar");

  if (!membresia) {
    redirect(
      buildAdminHref("/pos/inicio", {
        organizationId: organizacionId,
        extra: { error: "no-acceso" },
      }),
    );
    return;
  }

  await guardarConfiguracionesPos(
    organizacionId,
    valores as Record<string, boolean>,
  );

  redirect(buildAdminHref("/pos", { organizationId: organizacionId, extra: { nueva: "1" } }));
}
