package dev.jeanribeiro.screeninvite;

import android.text.InputType;
import android.view.inputmethod.EditorInfo;
import java.util.HashSet;
import java.util.Set;

final class RemoteTextPolicy {
    enum Edit { IGNORE, INSERT, BACKSPACE }

    private final Set<String> modifiers = new HashSet<>();

    static boolean eligible(String appPackage, String editorPackage, int inputType, int imeOptions) {
        if (editorPackage == null || editorPackage.trim().isEmpty() || editorPackage.equals(appPackage)
            || editorPackage.equals("android") || editorPackage.startsWith("com.android.")
            || editorPackage.endsWith(".settings") || editorPackage.endsWith(".permissioncontroller")
            || editorPackage.endsWith(".packageinstaller") || editorPackage.endsWith(".systemui")
            || (imeOptions & EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING) != 0) return false;
        if ((inputType & InputType.TYPE_MASK_CLASS) != InputType.TYPE_CLASS_TEXT) return false;
        int variation = inputType & InputType.TYPE_MASK_VARIATION;
        return variation == InputType.TYPE_TEXT_VARIATION_NORMAL
            || variation == InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT;
    }

    Edit edit(String key, boolean pressed) {
        switch (key) {
            case "Control", "Alt", "Meta", "AltGraph" -> {
                if (pressed) modifiers.add(key);
                else modifiers.remove(key);
                return Edit.IGNORE;
            }
            default -> { }
        }
        if (!pressed || !modifiers.isEmpty()) return Edit.IGNORE;
        if ("Backspace".equals(key)) return Edit.BACKSPACE;
        if (key.codePointCount(0, key.length()) != 1) return Edit.IGNORE;
        int codePoint = key.codePointAt(0);
        if (Character.isISOControl(codePoint) || Character.isIdentifierIgnorable(codePoint)) return Edit.IGNORE;
        return switch (Character.getType(codePoint)) {
            case Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR, Character.UNASSIGNED,
                Character.SURROGATE, Character.PRIVATE_USE -> Edit.IGNORE;
            default -> Edit.INSERT;
        };
    }

    void reset() { modifiers.clear(); }
}
