import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import styles from './duel.module.css';
import { getDuelChat, sendDuelChat } from '../../../../lib/utils/apiDuel';
import { getSocket } from '../../../../lib/socket';

const MAX_LENGTH = 200; // the server refuses anything longer

const merge = (list, extra) => {
  const known = new Set(list.map((m) => m.id));
  return [...list, ...extra.filter((m) => !known.has(m.id))].sort((a, b) => a.at - b.at);
};

// The duel's messages, loaded once (and again after a reconnection) and then live. `visible`: whether
// the chat is on screen; what the rival writes meanwhile counts as unread.
export function useDuelChat(matchId, you, visible) {
  const [messages, setMessages] = useState([]);
  const [seenAt, setSeenAt] = useState(0);

  useEffect(() => {
    setMessages([]);
    if (!matchId) return undefined;
    const load = () => getDuelChat(matchId).then((list) => setMessages((now) => merge(now, list))).catch(() => {});
    load();
    const socket = getSocket();
    const onChat = (data) => {
      if (data.matchId === matchId) setMessages((now) => merge(now, [data.message]));
    };
    socket.on('duel:chat', onChat);
    socket.on('connect', load);
    return () => {
      socket.off('duel:chat', onChat);
      socket.off('connect', load);
    };
  }, [matchId]);

  const lastAt = messages.length ? messages[messages.length - 1].at : 0;
  useEffect(() => {
    if (visible) setSeenAt(lastAt);
  }, [visible, lastAt]);

  const send = useCallback(
    async (text) => {
      const message = await sendDuelChat(matchId, text);
      setMessages((now) => merge(now, [message]));
    },
    [matchId],
  );

  const unread = visible ? 0 : messages.filter((m) => m.from !== you && m.at > seenAt).length;
  return { messages, send, unread };
}

export function DuelChat({ chat, you, names, vsBot, hidden, top }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const scrollRef = useRef(null);
  const count = chat.messages.length;

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [count, hidden]);

  const submit = async (e) => {
    e.preventDefault();
    const clean = text.trim();
    if (!clean || sending) return;
    setSending(true);
    try {
      await chat.send(clean);
      setText('');
    } catch (error) {
      toast.error((error.response && error.response.data && error.response.data.error) || 'No se pudo enviar el mensaje.', { autoClose: 2500, theme: 'dark' });
    } finally {
      setSending(false);
    }
  };

  return (
    <section className={`${styles.chat} ${hidden ? styles.chatHidden : ''}`} style={{ '--chat-top': `${top}px` }} aria-label='Chat de la partida'>
      <span className={styles.logTitle}>Chat</span>
      <div className={styles.chatScroll} ref={scrollRef} aria-live='polite'>
        {!count && <p className={styles.chatEmpty}>{vsBot ? 'Juegas contra el bot: no responde a los mensajes.' : 'Escribe a tu rival.'}</p>}
        {chat.messages.map((m) => (
          <div key={m.id} className={`${styles.chatLine} ${m.from === you ? styles.chatMine : ''}`}>
            <strong>{names[m.from]}:</strong> {m.text}
          </div>
        ))}
      </div>
      <form className={styles.chatForm} onSubmit={submit}>
        <input className={styles.chatInput} value={text} onChange={(e) => setText(e.target.value)} maxLength={MAX_LENGTH} placeholder='Escribe un mensaje…' aria-label='Mensaje' />
        <button type='submit' className={styles.chatSend} disabled={!text.trim() || sending}>
          Enviar
        </button>
      </form>
    </section>
  );
}
