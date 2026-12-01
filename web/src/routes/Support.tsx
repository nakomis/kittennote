import { InfoPage } from '@/components/InfoPage';
import { ISSUES_URL, SUPPORT_EMAIL } from '@/routes/Privacy';

function Support() {
  return (
    <InfoPage title="Support">
      <p>
        KittenNote is a personal notes app with web, iPhone, iPad and Mac versions: rich-text notes,
        notebooks, tags, attachments, offline editing and shared notebooks. It is made by Martin
        Harris for himself and his family.
      </p>

      <h2>Getting an account</h2>
      <p>
        KittenNote is invite-only and there is no self sign-up. If you would like an account, ask
        Martin.
      </p>

      <h2>Getting help</h2>
      <p>
        Open an issue at <a href={ISSUES_URL}>{ISSUES_URL}</a>, or email{' '}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. See also the{' '}
        <a href="/privacy">privacy policy</a>.
      </p>

      <h2>Frequently asked questions</h2>

      <h3 className="font-semibold">Can I edit offline?</h3>
      <p>
        Yes, in the Apple apps. They keep a copy of your notes on the device, and changes made
        offline are queued and synced automatically when you are back online.
      </p>

      <h3 className="font-semibold">What does &ldquo;(conflict copy)&rdquo; mean?</h3>
      <p>
        If the same note was changed in two places before they could sync, KittenNote keeps both
        rather than losing either. The second is saved as a new note with &ldquo;(conflict
        copy)&rdquo; in the title. Compare them, keep what you want, and delete the other.
      </p>

      <h3 className="font-semibold">How do I share a notebook?</h3>
      <p>
        Open the notebook&rsquo;s share option, enter the email address of another KittenNote user,
        and choose read or write access. They need an account first. You can remove them again at
        any time.
      </p>

      <h3 className="font-semibold">Can I import from Evernote?</h3>
      <p>
        Yes. Export your notes from Evernote as .enex files, sign in to the web app, open the Import
        page from the sidebar, and choose the files.
      </p>
    </InfoPage>
  );
}

export default Support;
