package app.sutra.memory;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PayAppsTest {
    @Test public void knowsPaymentApps() {
        for (String p : new String[] {"com.google.android.apps.nbu.paisa.user", "com.phonepe.app", "net.one97.paytm", "in.org.npci.upiapp", "com.dreamplug.androidapp",
            "com.csam.icici.bank.imobile", "com.snapwork.hdfc", "com.sbi.upi", "com.kotak811mobilebankingapp.instantsavingsupiscanandpayrecharge"}) assertTrue(p, PayApps.is(p));
    }
    @Test public void leavesOthersAlone() {
        for (String p : new String[] {"com.whatsapp", "com.samsung.android.spay", "com.google.android.apps.walletnfcrel", "com.splitmoney.app", "com.android.chrome", "com.google.android.gm", "com.android.systemui", "com.android.systemui.plugin.globalactions.wallet", "com.payroll.hr", "app.sutra.memory",
            "com.google.android.inputmethod.latin", "com.spotify.music"}) assertFalse(p, PayApps.is(p));
    }
}
