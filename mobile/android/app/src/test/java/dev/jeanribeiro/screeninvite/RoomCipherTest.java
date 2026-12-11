package dev.jeanribeiro.screeninvite;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.security.GeneralSecurityException;
import org.junit.Test;

public class RoomCipherTest {
    private static final String ROOM = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    private static final String KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    // AES-GCM vectors produced with the browser protocol's role/sequence nonce and room AAD.
    private static final String OFFER = "AAAAAQAAAAAAAAAB0DWvp6C6weHIWHnbjrEa61MsiHeKs2WHUWhnOxwCyQlsERuKuisWQfCJxtY";
    private static final String ANSWER = "AAAAAgAAAAAAAAABxdpUhLw6FcCeB9u9wifDjATan0UAnBuGSI2ZGVLZHCi2JTbcF7zMia3gaxAF";

    @Test public void hostAndBrowserAgreeOnPacketFormat() throws GeneralSecurityException {
        RoomCipher cipher = cipher();
        assertEquals(OFFER, cipher.seal("{\"kind\":\"offer\",\"attempt\":1}"));
        assertEquals("{\"kind\":\"answer\",\"attempt\":1}", cipher.open(ANSWER));
        assertThrows(GeneralSecurityException.class, () -> cipher.open(ANSWER));
    }

    @Test public void tamperedPacketDoesNotAdvanceTheSequence() throws GeneralSecurityException {
        RoomCipher cipher = cipher();
        String tampered = ANSWER.substring(0, 20) + "A" + ANSWER.substring(21);
        assertThrows(GeneralSecurityException.class, () -> cipher.open(tampered));
        assertEquals("{\"kind\":\"answer\",\"attempt\":1}", cipher.open(ANSWER));
    }

    private static RoomCipher cipher() {
        return new RoomCipher(new RoomCipher.Invitation(ROOM, "", "", KEY));
    }
}
