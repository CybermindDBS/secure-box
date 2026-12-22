/**
 * Words that may have an email address in them ("Signed in · you@example.com"). The address stays
 * in one piece when a line has room for it, and breaks before its @ when none has: never mid-word.
 */
export function WithAddress({ text }) {
  const [, before, name, domain, after] = /^(.*?)([^\s@]+)(@\S+)(.*)$/.exec(text || '') || [];
  if (!name) return text;
  return (
    <>
      {before}
      <span className="address">
        {name}
        <wbr />
        {domain}
      </span>
      {after}
    </>
  );
}
