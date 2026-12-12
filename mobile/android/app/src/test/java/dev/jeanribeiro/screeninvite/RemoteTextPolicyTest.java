package dev.jeanribeiro.screeninvite;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.text.InputType;
import android.view.inputmethod.EditorInfo;
import org.junit.Test;

public class RemoteTextPolicyTest {
    private static final String HOST = "dev.jeanribeiro.screeninvite";
    private static final String EDITOR = "org.example.notes";

    @Test public void allowsOrdinaryTextFieldsOnly() {
        int text = InputType.TYPE_CLASS_TEXT;
        assertTrue(RemoteTextPolicy.eligible(HOST, EDITOR, text | InputType.TYPE_TEXT_FLAG_MULTI_LINE, 0));
        assertTrue(RemoteTextPolicy.eligible(HOST, EDITOR, text | InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT, 0));
        assertFalse(RemoteTextPolicy.eligible(HOST, EDITOR, InputType.TYPE_NULL, 0));
        assertFalse(RemoteTextPolicy.eligible(HOST, EDITOR, InputType.TYPE_CLASS_NUMBER, 0));
        assertFalse(RemoteTextPolicy.eligible(HOST, EDITOR, text, EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING));
        for (int variation : new int[]{InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
            InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, InputType.TYPE_TEXT_VARIATION_URI, InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS}) {
            assertFalse(RemoteTextPolicy.eligible(HOST, EDITOR, text | variation, 0));
        }
    }

    @Test public void excludesTheHostAndSystemSurfaces() {
        for (String name : new String[]{null, " ", HOST, "android", "com.android.systemui", "com.vendor.settings", "com.google.android.permissioncontroller"}) {
            assertFalse(RemoteTextPolicy.eligible(HOST, name, InputType.TYPE_CLASS_TEXT, 0));
        }
    }

    @Test public void acceptsCharactersAndBackspaceWithoutExecutingShortcuts() {
        RemoteTextPolicy policy = new RemoteTextPolicy();
        assertEquals(RemoteTextPolicy.Edit.INSERT, policy.edit("é", true));
        assertEquals(RemoteTextPolicy.Edit.INSERT, policy.edit("😀", true));
        assertEquals(RemoteTextPolicy.Edit.BACKSPACE, policy.edit("Backspace", true));
        assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit("Backspace", false));
        assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit("Control", true));
        assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit("a", true));
        assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit("Control", false));
        assertEquals(RemoteTextPolicy.Edit.INSERT, policy.edit("A", true));
        assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit("Alt", true));
        policy.reset();
        assertEquals(RemoteTextPolicy.Edit.INSERT, policy.edit("z", true));
        for (String key : new String[]{"Enter", "Tab", "Escape", "F5", "\n", "\u202E", "\u2028", "ab", ""}) {
            assertEquals(RemoteTextPolicy.Edit.IGNORE, policy.edit(key, true));
        }
    }
}
