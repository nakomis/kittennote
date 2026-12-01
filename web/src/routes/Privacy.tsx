import { InfoPage } from '@/components/InfoPage';

export const SUPPORT_EMAIL = 'support@nakomis.com';
export const ISSUES_URL = 'https://github.com/nakomis/kittennote/issues';

function Privacy() {
  return (
    <InfoPage title="Privacy policy">
      <p className="text-sm text-muted-foreground">Last updated 1 December 2026.</p>
      <p>
        KittenNote is a personal notes app made by Martin Harris for himself and his family.
        Accounts are invite-only. This page explains what it stores, where, and what you can do
        about it.
      </p>

      <h2>What is stored</h2>
      <ul>
        <li>Your email address and name, from your sign-in account (Amazon Cognito).</li>
        <li>Your notes, notebooks, tags and attachments.</li>
        <li>Who you have shared notebooks with, and the access they have.</li>
      </ul>

      <h2>Where it is stored</h2>
      <p>
        Everything is kept in Amazon Web Services (DynamoDB and S3) in London (eu-west-2), in Martin
        Harris&rsquo;s own AWS account. It is encrypted at rest and only ever transmitted over
        HTTPS.
      </p>

      <h2>On your devices</h2>
      <p>
        The Apple apps keep a copy of your notes on your device so that they work offline. Signing
        out removes that copy.
      </p>

      <h2>Shared notebooks</h2>
      <p>
        If you share a notebook, the people you share it with can see its notes and, if you give
        them write access, change them. You can stop sharing at any time.
      </p>

      <h2>What we do not do</h2>
      <p>
        KittenNote has no analytics, no advertising and no tracking, and your data is never sold or
        shared with third parties, other than AWS as the hosting provider. Standard AWS service logs
        may be kept for diagnostics.
      </p>

      <h2>Deleting your data</h2>
      <p>
        Notes in the trash can be deleted for ever. Backups (DynamoDB point-in-time recovery) may
        hold data for up to 35 days afterwards. To delete your account and all of your data, contact
        Martin.
      </p>

      <h2>Contact</h2>
      <p>
        Open an issue at <a href={ISSUES_URL}>{ISSUES_URL}</a>, or email{' '}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
      </p>
    </InfoPage>
  );
}

export default Privacy;
