-- Reads that seek instead of walking the pub's history: look(since) by room and time, ask_polly's replies by the
-- line they answer, and say's daily cap by patron and time.
CREATE INDEX IF NOT EXISTS messages_room_time ON messages (room, created_at);
CREATE INDEX IF NOT EXISTS messages_reply_to ON messages (reply_to_message_id);
CREATE INDEX IF NOT EXISTS messages_patron_time ON messages (patron_id, created_at);
