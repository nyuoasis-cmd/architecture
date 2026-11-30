export default function AiTrialNotice({ message }: { message: string }) {
  return (
    <span role="alert">
      {message}{' '}
      <a className="underline" href="https://teachermate.co.kr" target="_blank" rel="noopener noreferrer">
        문의하기
      </a>
    </span>
  );
}
