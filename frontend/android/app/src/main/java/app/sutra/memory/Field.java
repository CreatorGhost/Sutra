package app.sutra.memory;

import android.text.InputType;
import android.view.inputmethod.EditorInfo;

/** What a text field is for, from what it tells the keyboard. */
final class Field {
    private Field() {}

    /** Never passwords, and not number, phone or date fields. */
    static boolean typable(int inputType) {
        int kind = inputType & InputType.TYPE_MASK_CLASS, v = variation(inputType);
        if (kind == InputType.TYPE_CLASS_NUMBER || kind == InputType.TYPE_CLASS_PHONE || kind == InputType.TYPE_CLASS_DATETIME) return false;
        return v != InputType.TYPE_TEXT_VARIATION_PASSWORD && v != InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            && v != InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD;
    }

    static boolean search(int inputType, int imeOptions) {
        int action = imeOptions & EditorInfo.IME_MASK_ACTION;
        return action == EditorInfo.IME_ACTION_SEARCH || action == EditorInfo.IME_ACTION_GO || variation(inputType) == InputType.TYPE_TEXT_VARIATION_URI;
    }

    static boolean email(int inputType) {
        int v = variation(inputType);
        return v == InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS || v == InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS;
    }

    private static int variation(int inputType) {
        return (inputType & InputType.TYPE_MASK_CLASS) == InputType.TYPE_CLASS_TEXT ? inputType & InputType.TYPE_MASK_VARIATION : 0;
    }
}
