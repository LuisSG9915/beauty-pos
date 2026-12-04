import Link from "next/link";
import { notFound } from "next/navigation";

import { MemberInviteForm } from "@/app/admin/usuarios/member-invite-form";
import { MemberCard, PendingInvitations, type MemberRow } from "@/app/admin/usuarios/member-card";
import { FormSheet } from "@/components/admin/form-sheet";
import { AdminNavTabs, EQUIPO_TABS } from "@/components/admin/admin-nav-tabs";
import { AdminPageHeader } from "@/components/admin/page-header";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { getDatabase } from "@/db/client";
import { getAdminContext, type AdminSearchParams } from "@/lib/admin-context";
import { cargarPantallaUsuarios } from "@/modules/usuarios/queries";
import { hasPermission, requireAccessPermission } from "@/lib/auth/authorization";
import { buildAdminHref, firstParam } from "@/lib/url-context";

export const dynamic = "force-dynamic";

type SearchParams = Promise<AdminSearchParams>;

export default async function UsuariosPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const context = await getAdminContext(params);
  if (!context.organization) notFound();
  requireAccessPermission(context.access, "usuarios.ver");
  const organizationId = context.organization.id;
  const db = getDatabase();

  const canInvite = hasPermission(context.access, "usuarios.invitar");
  const canEdit = hasPermission(context.access, "usuarios.editar");
  // El control de sucursales comparte `setUsuarioSucursalesAction`, protegida
  // por `sucursales.editar`.
  const canEditBranches =
    hasPermission(context.access, "sucursales.editar") && !context.access.soloLectura;
  // El editor solo puede otorgar sucursales dentro de su propio alcance;
  // `context.branches` ya viene filtrado por `access.branchIds`.
  const assignableBranches = context.branches.map((branch) => ({
    id: branch.id,
    nombre: branch.nombre,
  }));

  // Miembros (con sus roles y sucursales activas asignadas), catálogo de
  // roles, invitaciones pendientes y nombres de sucursales en UNA sola ronda
  // SQL (antes eran 6 consultas en 4 rondas secuenciales).
  const datos = await cargarPantallaUsuarios(db, organizationId);
  const members: MemberRow[] = datos?.miembros ?? [];
  const roles = datos?.roles ?? [];
  const invitations = (datos?.invitaciones ?? []).map((inv) => ({
    ...inv,
    expiraAt: new Date(inv.expiraAt),
  }));
  const allBranches = datos?.sucursales ?? [];

  const branchNames = new Map(assignableBranches.map((b) => [b.id, b.nombre]));
  const allBranchNames = new Map(allBranches.map((b) => [b.id, b.nombre]));
  for (const [id, nombre] of branchNames) allBranchNames.set(id, nombre);
  const roleNames = new Map(roles.map((r) => [r.id, r.nombre]));

  return (
    <div className="space-y-6">
      <AdminPageHeader
        actions={
          canInvite ? (
            <Button
              data-action-clave="1"
              data-action-id="usuarios.invitacion.abrir_formulario"
              nativeButton={false}
              render={<Link href={buildAdminHref("/usuarios", { organizationId, extra: { nuevo: "invitacion" } })} />}
              size="lg"
            >
              Invitar miembro
            </Button>
          ) : undefined
        }
        description="Miembros del negocio, sus roles y las sucursales donde trabajan."
        tabs={
          <AdminNavTabs
            organizationId={organizationId}
            tabs={EQUIPO_TABS}
          />
        }
        title="Equipo"
      />
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)]">
        <div className="space-y-4">
          {members.length === 0 ? (
            <EmptyState description="Todavía no hay miembros en este negocio." title="Sin miembros" />
          ) : (
            members.map((member) => (
              <MemberCard
                allBranchNames={Object.fromEntries(allBranchNames)}
                assignableBranches={assignableBranches}
                canEdit={canEdit && member.usuarioId !== context.user.id}
                canEditBranches={canEditBranches && member.usuarioId !== context.user.id}
                isSelf={member.usuarioId === context.user.id}
                key={member.miembroId}
                member={member}
                organizationId={organizationId}
                roles={roles}
                sucursalActualId={context.sucursalId}
              />
            ))
          )}
        </div>
        <div className="space-y-4">
          <PendingInvitations
            canCancel={canInvite}
            invitations={invitations.map((inv) => ({
              id: inv.id,
              correo: inv.correo,
              nombre: inv.nombre,
              expiraAt: inv.expiraAt,
              rolNombre: inv.rolId ? (roleNames.get(inv.rolId) ?? "—") : "—",
              sucursalNombre: inv.sucursalId ? (allBranchNames.get(inv.sucursalId) ?? "—") : "—",
            }))}
            organizationId={organizationId}
          />
        </div>
      </div>

      {canInvite && firstParam(params.nuevo) === "invitacion" ? (
        <FormSheet
          closeHref={buildAdminHref("/usuarios", { organizationId })}
          description="El correo recibirá un enlace de acceso."
          title="Invitar miembro"
        >
          <MemberInviteForm
            branches={assignableBranches}
            organizationId={organizationId}
            roles={roles.map((r) => ({ id: r.id, nombre: r.nombre }))}
          />
        </FormSheet>
      ) : null}
    </div>
  );
}
