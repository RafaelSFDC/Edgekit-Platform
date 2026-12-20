import React, { useState, useMemo } from 'react';
import {
  Users,
  UserPlus,
  Trash2,
  Search,
  RefreshCw,
  Clock,
  Laptop,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { QueryError } from '../common/QueryError';
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from '@/components/ui/table';
import {
  Empty,
  EmptyHeader,
  EmptyTitle,
  EmptyDescription,
  EmptyMedia,
} from '@/components/ui/empty';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { useI18n, formatMessage } from '@/i18n/context';
import {
  useAdminCreateUserMutation,
  useAdminUpdateUserRoleMutation,
  useAdminDeleteUserMutation,
  useUserSessionsQuery,
  useRevokeSessionMutation,
} from '../../hooks/api/use-auth';

interface UserListTabProps {
  users: any[];
  isLoading: boolean;
  onRefresh: () => void;
}

export const UserListTab: React.FC<UserListTabProps> = ({
  users,
  isLoading,
  onRefresh,
}) => {
  const { t } = useI18n();
  const [searchTerm, setSearchTerm] = useState('');

  // Create User Modal
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');

  // Delete User Modal
  const [deletingUser, setDeletingUser] = useState<any | null>(null);

  // User Sessions Modal
  const [viewingSessionsUser, setViewingSessionsUser] = useState<any | null>(null);

  const createUserMutation = useAdminCreateUserMutation();
  const updateRoleMutation = useAdminUpdateUserRoleMutation();
  const deleteUserMutation = useAdminDeleteUserMutation();

  const {
    data: userSessions = [],
    isLoading: loadingSessions,
    refetch: refetchSessions,
    isError: sessionsError,
  } =
    useUserSessionsQuery(viewingSessionsUser?.id || '');
  const revokeSessionMutation = useRevokeSessionMutation(viewingSessionsUser?.id);

  const filteredUsers = useMemo(() => {
    if (!searchTerm.trim()) return users;
    const term = searchTerm.toLowerCase();
    return users.filter(
      (u) =>
        (u.name && u.name.toLowerCase().includes(term)) ||
        (u.email && u.email.toLowerCase().includes(term)) ||
        (u.id && u.id.toLowerCase().includes(term)),
    );
  }, [users, searchTerm]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !password.trim()) {
      toast.error(t.auth.userList.requiredFields);
      return;
    }

    try {
      await createUserMutation.mutateAsync({
        name: name.trim(),
        email: email.trim(),
        password,
        role,
      });
      toast.success(t.auth.userList.createdSuccess);
      setIsCreateOpen(false);
      setName('');
      setEmail('');
      setPassword('');
      setRole('user');
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || t.auth.userList.createError);
    }
  };

  const handleToggleRole = async (user: any) => {
    const newRole = user.role === 'admin' ? 'user' : 'admin';
    try {
      await updateRoleMutation.mutateAsync({ id: user.id, role: newRole });
      toast.success(
        formatMessage(t.auth.userList.roleChanged, {
          name: user.name || user.email,
          role: newRole,
        }),
      );
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || t.auth.userList.roleUpdateError);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingUser) return;
    try {
      await deleteUserMutation.mutateAsync(deletingUser.id);
      toast.success(
        formatMessage(t.auth.userList.deletedSuccess, {
          name: deletingUser.name || deletingUser.email,
        }),
      );
      setDeletingUser(null);
      onRefresh();
    } catch (err: any) {
      toast.error(err.message || t.auth.userList.deleteError);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    try {
      await revokeSessionMutation.mutateAsync(sessionId);
      toast.success(t.auth.sessions.revokedSuccess);
      refetchSessions();
    } catch (err: any) {
      toast.error(err.message || t.auth.sessions.revokeError);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground pointer-events-none" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={t.auth.userList.searchPlaceholder}
            aria-label={t.auth.userList.searchPlaceholder}
            className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-muted/40 border border-border/70 text-xs text-foreground placeholder:text-muted-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
          />
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={onRefresh}
            className="h-8 text-xs px-2.5 gap-1.5 cursor-pointer text-muted-foreground hover:text-foreground"
            title={t.auth.userList.refreshTitle}
          >
            <RefreshCw className={`size-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>{t.auth.refresh}</span>
          </Button>

          <Button
            size="sm"
            onClick={() => setIsCreateOpen(true)}
            className="h-8 text-xs px-3 gap-1.5 cursor-pointer bg-primary hover:bg-primary/90 text-primary-foreground shadow-xs"
          >
            <UserPlus className="size-3.5" />
            <span>{t.auth.userList.newUser}</span>
          </Button>
        </div>
      </div>

      {/* Users Table */}
      <div className="border border-border/70 rounded-xl overflow-hidden bg-card/40">
        <div className="p-3.5 border-b border-border/70 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-primary" />
            <h3 className="text-xs font-semibold text-foreground">{t.auth.usersCount}</h3>
          </div>
          <Badge variant="outline" className="text-xs font-mono">
            {formatMessage(t.auth.userList.usersCountLabel, { count: filteredUsers.length })}
          </Badge>
        </div>

        {isLoading ? (
          <div className="p-12 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
            <RefreshCw className="size-4 animate-spin text-primary" />
            <span>{t.auth.userList.loading}</span>
          </div>
        ) : filteredUsers.length === 0 ? (
          <div className="p-6">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Users className="size-4" />
                </EmptyMedia>
                <EmptyTitle>
                  {users.length === 0
                    ? t.auth.userList.emptyTitle
                    : t.auth.userList.noResultsTitle}
                </EmptyTitle>
                <EmptyDescription>
                  {users.length === 0
                    ? t.auth.userList.emptyDescription
                    : t.auth.userList.noResultsDescription}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <Table>
            <TableHeader className="bg-muted/60">
              <TableRow>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase">
                  {t.auth.columns.user}
                </TableHead>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase">
                  {t.auth.columns.email}
                </TableHead>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase">
                  {t.auth.columns.role}
                </TableHead>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase">
                  {t.auth.columns.twoFactor}
                </TableHead>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase">
                  {t.auth.columns.createdAt}
                </TableHead>
                <TableHead className="text-[11px] font-semibold text-muted-foreground uppercase text-right">
                  {t.auth.columns.actions}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredUsers.map((user) => (
                <TableRow key={user.id} className="hover:bg-muted/30 transition-colors group">
                  <TableCell className="py-2.5">
                    <div className="flex items-center gap-2.5">
                      <div className="size-7 rounded-full bg-primary/10 text-primary font-semibold text-xs flex items-center justify-center shrink-0">
                        {user.name ? user.name.slice(0, 2).toUpperCase() : 'U'}
                      </div>
                      <div className="min-w-0">
                        <p className="font-medium text-foreground truncate">{user.name || t.auth.noName}</p>
                        <p className="font-mono text-[10px] text-muted-foreground truncate">{user.id}</p>
                      </div>
                    </div>
                  </TableCell>

                  <TableCell className="py-2.5 text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate">{user.email}</span>
                      {user.emailVerified && (
                        <span title={t.auth.userList.emailVerified}>
                          <CheckCircle2 className="size-3 text-emerald-500 shrink-0" />
                        </span>
                      )}
                    </div>
                  </TableCell>

                  <TableCell className="py-2.5">
                    <button
                      type="button"
                      aria-label={formatMessage(t.auth.userList.toggleRoleAria, {
                        name: user.name || user.email,
                      })}
                      onClick={() => handleToggleRole(user)}
                      title={t.auth.userList.toggleRoleTitle}
                      className="cursor-pointer"
                    >
                      <Badge
                        variant={user.role === 'admin' ? 'default' : 'secondary'}
                        className={`text-[10px] ${
                          user.role === 'admin' ? 'bg-orange-500 hover:bg-orange-600' : ''
                        }`}
                      >
                        {user.role || 'user'}
                      </Badge>
                    </button>
                  </TableCell>

                  <TableCell className="py-2.5">
                    {user.twoFactorEnabled ? (
                      <Badge variant="outline" className="text-[10px] text-emerald-500 border-emerald-500/30 bg-emerald-500/10">
                        {t.auth.statusActive}
                      </Badge>
                    ) : (
                      <span className="text-[11px] text-muted-foreground/60">—</span>
                    )}
                  </TableCell>

                  <TableCell className="py-2.5 text-muted-foreground font-mono text-[11px]">
                    {user.createdAt ? new Date(user.createdAt).toLocaleDateString() : '—'}
                  </TableCell>

                  <TableCell className="py-2.5 text-right whitespace-nowrap">
                    <div className="flex items-center justify-end gap-1.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setViewingSessionsUser(user)}
                        className="h-7 text-xs px-2 gap-1 cursor-pointer text-muted-foreground hover:text-foreground"
                        title={t.auth.userList.viewSessionsTitle}
                      >
                        <Laptop className="size-3.5" />
                        <span>{t.auth.userList.sessions}</span>
                      </Button>

                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setDeletingUser(user)}
                        className="size-7 text-muted-foreground hover:text-destructive cursor-pointer"
                        title={t.auth.userList.deleteUser}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>

      {/* Modal Criar Usuário */}
      <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t.auth.createUser.title}</DialogTitle>
            <DialogDescription>
              {t.auth.createUser.description}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateUser} className="space-y-3.5 py-2">
            <div className="space-y-1">
              <label htmlFor="create-user-name" className="text-xs font-semibold text-foreground">{t.auth.createUser.nameLabel}</label>
              <input
                id="create-user-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.auth.createUser.namePlaceholder}
                required
                className="w-full h-8.5 rounded-lg bg-muted/40 border border-border/70 px-3 text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="create-user-email" className="text-xs font-semibold text-foreground">{t.auth.createUser.emailLabel}</label>
              <input
                id="create-user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={t.auth.createUser.emailPlaceholder}
                required
                className="w-full h-8.5 rounded-lg bg-muted/40 border border-border/70 px-3 text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="create-user-password" className="text-xs font-semibold text-foreground">{t.auth.createUser.passwordLabel}</label>
              <input
                id="create-user-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t.auth.createUser.passwordPlaceholder}
                required
                minLength={8}
                className="w-full h-8.5 rounded-lg bg-muted/40 border border-border/70 px-3 text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="create-user-role" className="text-xs font-semibold text-foreground">{t.auth.createUser.roleLabel}</label>
              <select
                id="create-user-role"
                value={role}
                onChange={(e) => setRole(e.target.value as any)}
                className="w-full h-8.5 rounded-lg bg-muted/40 border border-border/70 px-2.5 text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary"
              >
                <option value="user">{t.auth.createUser.roleUser}</option>
                <option value="admin">{t.auth.createUser.roleAdmin}</option>
              </select>
            </div>

            <DialogFooter className="pt-2">
              <Button type="button" variant="outline" onClick={() => setIsCreateOpen(false)}>
                {t.auth.cancel}
              </Button>
              <Button type="submit" disabled={createUserMutation.isPending}>
                {createUserMutation.isPending ? t.auth.createUser.submitting : t.auth.createUser.submit}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Modal Sessões do Usuário */}
      <Dialog
        open={Boolean(viewingSessionsUser)}
        onOpenChange={(open) => !open && setViewingSessionsUser(null)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <div className="flex items-center gap-2">
              <Laptop className="size-4 text-primary" />
              <DialogTitle>
                {formatMessage(t.auth.sessions.title, {
                  name: viewingSessionsUser?.name || viewingSessionsUser?.email || '',
                })}
              </DialogTitle>
            </div>
            <DialogDescription>
              {t.auth.sessions.description}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2 py-2 max-h-[350px] overflow-y-auto">
            {sessionsError ? (
              <QueryError onRetry={() => refetchSessions()} />
            ) : loadingSessions ? (
              <div className="p-8 text-center text-xs text-muted-foreground">
                {t.auth.sessions.loading}
              </div>
            ) : userSessions.length === 0 ? (
              <div className="p-8 text-center text-xs text-muted-foreground">
                {t.auth.sessions.empty}
              </div>
            ) : (
              userSessions.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between p-3 rounded-lg bg-muted/40 border border-border/70 text-xs"
                >
                  <div className="space-y-1 min-w-0 pr-2">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-foreground truncate max-w-[200px]">
                        {s.userAgent || t.auth.sessions.unknownAgent}
                      </span>
                      {s.ipAddress && (
                        <Badge variant="outline" className="text-[10px] font-mono">
                          {s.ipAddress}
                        </Badge>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground flex items-center gap-1 font-mono">
                      <Clock className="size-3" />
                      {formatMessage(t.auth.sessions.expiresAt, {
                        date: new Date(s.expiresAt).toLocaleString(),
                      })}
                    </p>
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleRevokeSession(s.id)}
                    className="h-7 text-xs px-2 text-rose-500 hover:text-rose-600 hover:bg-rose-500/10 cursor-pointer shrink-0"
                  >
                    {t.auth.sessions.revoke}
                  </Button>
                </div>
              ))
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setViewingSessionsUser(null)}>
              {t.auth.close}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal Confirmar Exclusão */}
      <Dialog
        open={Boolean(deletingUser)}
        onOpenChange={(open) => !open && setDeletingUser(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <div className="flex items-center gap-2 text-destructive">
              <AlertCircle className="size-5" />
              <DialogTitle>{t.auth.deleteUser.title}</DialogTitle>
            </div>
            <DialogDescription>
              {t.auth.deleteUser.descriptionBefore}{' '}
              <strong>{deletingUser?.name || deletingUser?.email}</strong>
              {t.auth.deleteUser.descriptionAfter}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setDeletingUser(null)}>
              {t.auth.cancel}
            </Button>
            <Button
              variant="destructive"
              onClick={handleConfirmDelete}
              disabled={deleteUserMutation.isPending}
            >
              {deleteUserMutation.isPending ? t.auth.deleteUser.deleting : t.auth.deleteUser.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
