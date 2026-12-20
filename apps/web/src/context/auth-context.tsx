import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  LEGACY_STORAGE_KEY_ADMIN,
  fetchAuthMe,
  loginAuth,
  loginAdminCredentials,
  logoutAuth,
  checkSetupStatus,
  setUnauthorizedHandler,
} from '../services/api';
import { queryClient } from '../lib/query-client';
import type { AdminUser } from '../types';

interface AuthContextValue {
  isAuthenticated: boolean;
  isLoading: boolean;
  isLoggingIn: boolean;
  isSetupComplete: boolean;
  admin: AdminUser | null;
  apiKey: string | null;
  error: string | null;
  login: (key: string) => Promise<boolean>;
  loginWithCredentials: (credentials: { email: string; password: string }) => Promise<boolean>;
  logout: () => Promise<void>;
  checkSetup: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isSetupComplete, setIsSetupComplete] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const checkAuth = useCallback(async () => {
    try {
      // 1. Verifica status do setup da plataforma
      try {
        const setup = await checkSetupStatus();
        setIsSetupComplete(setup.isSetupComplete);
      } catch {
        // Se falhar a verificação de setup, assume completo por segurança
        setIsSetupComplete(true);
      }

      // 2. Verifica se já existe sessão válida (cookie HttpOnly)
      const res = await fetchAuthMe();
      if (res.authenticated) {
        setIsAuthenticated(true);
        if (res.data?.admin) {
          setAdmin(res.data.admin);
        }
      } else {
        setIsAuthenticated(false);
        setAdmin(null);
      }
    } catch {
      setIsAuthenticated(false);
      setAdmin(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    // Purga a chave legada que ficava exposta em localStorage
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LEGACY_STORAGE_KEY_ADMIN);
    }
    checkAuth();
  }, [checkAuth]);

  // Descarta dados em cache (queries, mutations) ao perder a sessão
  const resetClientState = useCallback(() => {
    queryClient.clear();
    setIsAuthenticated(false);
    setAdmin(null);
    setApiKey(null);
  }, []);

  // Resposta 401 em qualquer chamada derruba o estado local de sessão
  useEffect(() => {
    setUnauthorizedHandler(resetClientState);
    return () => setUnauthorizedHandler(null);
  }, [resetClientState]);

  const login = async (key: string): Promise<boolean> => {
    setIsLoggingIn(true);
    setError(null);
    try {
      const res = await loginAuth(key);
      if (res.authenticated) {
        setApiKey(key.trim());
        setIsAuthenticated(true);
        return true;
      }
      setError(null); // a UI traduz o fallback (t.login.invalidKey)
      return false;
    } catch (err: any) {
      const msg = err.message || 'Falha ao autenticar com a chave informada.';
      setError(msg);
      return false;
    } finally {
      setIsLoggingIn(false);
    }
  };

  const loginWithCredentials = async (credentials: {
    email: string;
    password: string;
  }): Promise<boolean> => {
    setIsLoggingIn(true);
    setError(null);
    try {
      const res = await loginAdminCredentials(credentials);
      if (res.authenticated) {
        setIsAuthenticated(true);
        if (res.admin) {
          setAdmin(res.admin);
        }
        return true;
      }
      setError(null); // a UI traduz o fallback (t.login.invalidCredentials)
      return false;
    } catch (err: any) {
      const msg = err.message || 'Falha ao autenticar com as credenciais informadas.';
      setError(msg);
      return false;
    } finally {
      setIsLoggingIn(false);
    }
  };

  const logout = async () => {
    try {
      await logoutAuth();
    } finally {
      // Limpa o cache mesmo se a chamada falhar: dados de outra sessão não podem
      // sobreviver ao logout.
      resetClientState();
    }
  };

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated,
        isLoading,
        isLoggingIn,
        isSetupComplete,
        admin,
        apiKey,
        error,
        login,
        loginWithCredentials,
        logout,
        checkSetup: checkAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
