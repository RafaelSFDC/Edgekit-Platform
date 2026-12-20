import { useState, useEffect, useRef, useCallback } from 'react';
import { broadcastRealtime } from '../../services/api';
import type { RealtimeMessage } from '../../types';

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

export function getWebSocketBaseUrl(): string {
  const apiBase =
    (typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env.VITE_API_BASE_URL as string | undefined)
      : '') || '';

  if (apiBase) {
    try {
      const url = new URL(apiBase, typeof window !== 'undefined' ? window.location.href : 'http://localhost');
      const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProtocol}//${url.host}${url.pathname.replace(/\/$/, '')}`;
    } catch {
      if (apiBase.startsWith('https://')) {
        return apiBase.replace(/^https:\/\//, 'wss://').replace(/\/$/, '');
      }
      if (apiBase.startsWith('http://')) {
        return apiBase.replace(/^http:\/\//, 'ws://').replace(/\/$/, '');
      }
    }
  }

  const wsProtocol = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = typeof window !== 'undefined' ? window.location.host : 'localhost:5173';
  return `${wsProtocol}//${host}`;
}

export function useRealtimeStream(channel = 'global') {
  // Digitar no inspetor não pode reabrir o WebSocket a cada tecla.
  const connectionChannel = useDebouncedValue(channel, 300);
  const [messages, setMessages] = useState<RealtimeMessage[]>([]);
  const [status, setStatus] = useState<'connected' | 'connecting' | 'disconnected'>('disconnected');
  const wsRef = useRef<WebSocket | null>(null);

  const isUnmountedRef = useRef(false);
  const reconnectTimeoutRef = useRef<any>(null);
  const connectRef = useRef<() => void>(() => {});
  // Cada conexão tem uma geração: o onclose de um socket substituído não pode
  // agendar reconexão (senão dois sockets se realimentam para sempre).
  const connectionGenerationRef = useRef(0);

  const connect = useCallback(() => {
    const generation = ++connectionGenerationRef.current;
    const isStale = () => generation !== connectionGenerationRef.current;

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
    }
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    if (isUnmountedRef.current) return;

    setStatus('connecting');
    const wsBase = getWebSocketBaseUrl();
    // Autenticação do WebSocket via cookie HttpOnly (o navegador envia no handshake).
    // Nenhuma chave secreta vai na URL.
    const wsUrl = `${wsBase}/api/v1/realtime/${encodeURIComponent(connectionChannel)}/ws?userName=AdminConsole`;

    try {
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (isStale() || isUnmountedRef.current) {
          try { ws.close(); } catch {}
          return;
        }
        setStatus('connected');
        setMessages((prev) => [
          {
            id: `sys_${Date.now()}`,
            channel: connectionChannel,
            event: 'system:connected',
            payload: { message: `Conectado ao canal "${connectionChannel}" via Durable Object` },
            timestamp: Date.now(),
          },
          ...prev,
        ]);
      };

      ws.onmessage = (event) => {
        if (isStale()) return;
        try {
          const parsed = JSON.parse(event.data);
          const msg: RealtimeMessage = {
            id: parsed.id || `msg_${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
            channel: parsed.channel || connectionChannel,
            event: parsed.event || 'broadcast',
            payload: parsed.payload || parsed.data || parsed,
            timestamp: parsed.timestamp || Date.now(),
          };
          setMessages((prev) => [msg, ...prev]);
        } catch {
          setMessages((prev) => [
            {
              id: `raw_${Date.now()}`,
              channel: connectionChannel,
              event: 'raw',
              payload: event.data,
              timestamp: Date.now(),
            },
            ...prev,
          ]);
        }
      };

      ws.onerror = () => {
        if (isStale()) return;
        setStatus('disconnected');
      };

      ws.onclose = () => {
        // Socket antigo (canal trocado/desmontado): não agenda reconexão
        if (isStale()) return;
        setStatus('disconnected');
        if (!isUnmountedRef.current) {
          reconnectTimeoutRef.current = setTimeout(() => {
            if (!isUnmountedRef.current) {
              connectRef.current();
            }
          }, 2500);
        }
      };

      wsRef.current = ws;
    } catch {
      setStatus('disconnected');
    }
  }, [connectionChannel]);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  useEffect(() => {
    isUnmountedRef.current = false;
    connect();
    return () => {
      isUnmountedRef.current = true;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      wsRef.current?.close();
    };
  }, [connect]);

  const clearMessages = () => setMessages([]);

  const triggerBroadcast = async (eventName: string, payload: any) => {
    // Mesmo canal do socket ativo (o digitado só vale após o debounce)
    return broadcastRealtime(connectionChannel, eventName, payload);
  };

  return {
    status,
    messages,
    clearMessages,
    triggerBroadcast,
    reconnect: connect,
  };
}
