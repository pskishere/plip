import { translate } from './index';

export function formatBookAuthor(author: string): string {
  switch (author) {
    case '':
    case '本地书籍':
      return translate('未知作者');
    case '文章摘录':
      return translate('文章摘录');
    default:
      return author;
  }
}

export function formatShelfGroup(group: string): string {
  switch (group) {
    case '':
    case '默认书架':
      return translate('默认书架');
    case '文章收藏':
      return translate('文章收藏');
    default:
      return group;
  }
}
